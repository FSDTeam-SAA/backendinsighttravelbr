import Trip from '../models/Trip.model.js';
import AppError from '../utils/AppError.js';
import catchAsync from '../utils/catchAsync.js';
import { sendResponse } from '../utils/sendResponse.js';
import { getPaginationMeta } from '../utils/commonFunctions.js';
import { uploadOnCloudinary, deleteFromCloudinary } from '../config/cloudinary.js';

// Safely parse a value that might arrive as a JSON string (multipart/form-data)
const safeParseJSON = (val) => {
  if (!val || typeof val !== 'string') return val;
  try { return JSON.parse(val); } catch { return val; }
};

// Fields an admin is allowed to write on a trip document
const TEXT_TRIP_FIELDS = ['name', 'startDate', 'endDate', 'departureTime'];
const JSON_TRIP_FIELDS = [
  'countries', 'travelers', 'itinerary', 'countryGuides', 'usefulApps', 'heroImage',
];

const pickTripFields = (body = {}) => {
  const fields = {};
  TEXT_TRIP_FIELDS.forEach((f) => {
    if (body[f] !== undefined) fields[f] = body[f];
  });
  JSON_TRIP_FIELDS.forEach((f) => {
    if (body[f] !== undefined) fields[f] = safeParseJSON(body[f]);
  });
  if (fields.heroImage === null) fields.heroImage = { public_id: '', url: '' };
  if (body.isDraft !== undefined) {
    // 'Ongoing' is re-evaluated against endDate by the pre-save hook
    fields.status = String(body.isDraft) === 'true' ? 'Draft' : 'Ongoing';
  }
  return fields;
};

// multer decodes file names as latin1, which breaks accented names
const originalName = (file) => Buffer.from(file.originalname, 'latin1').toString('utf8');

const collectAssetIds = (trip) =>
  [
    trip.heroImage?.public_id,
    ...(trip.itinerary ?? []).flatMap((day) =>
      day.timeSlots.flatMap((slot) => slot.attachments.map((a) => a.public_id))
    ),
  ].filter(Boolean);

// Delete files from storage once no trip uses them any more.
// Duplicated trips share files with the original, so always check first.
const releaseAssets = async (publicIds) => {
  await Promise.all(
    [...new Set(publicIds)].map(async (id) => {
      try {
        const inUse = await Trip.exists({
          $or: [
            { 'heroImage.public_id': id },
            { 'itinerary.timeSlots.attachments.public_id': id },
          ],
        });
        if (!inUse) await deleteFromCloudinary(id);
      } catch (err) {
        console.error(`Could not delete file ${id}:`, err?.message ?? err);
      }
    })
  );
};

// Fields an admin is allowed to set on a time slot
const ALLOWED_SLOT_FIELDS = ['activityTime', 'activityTitle', 'supplier', 'description', 'order'];

// Build one itinerary day per calendar day between startDate and endDate (inclusive)
const buildItinerary = (startDate, endDate) => {
  const days = [];
  const current = new Date(startDate);
  const end = new Date(endDate);
  let dayNumber = 1;
  while (current <= end) {
    days.push({ dayNumber, date: new Date(current), timeSlots: [] });
    current.setDate(current.getDate() + 1);
    dayNumber++;
  }
  return days;
};

// ── GET /trips ────────────────────────────────────────────────────────────────
export const getAllTrips = catchAsync(async (req, res, next) => {
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 10;
  const skip = (page - 1) * limit;

  const filter = {};

  if (req.query.search) {
    const regex = new RegExp(req.query.search, 'i');
    filter.$or = [{ name: regex }, { countries: regex }, { toCountry: regex }];
  }

  if (req.query.status && req.query.status !== 'All') {
    filter.status = req.query.status;
  }

  const total = await Trip.countDocuments(filter);
  const items = await Trip.find(filter)
    .skip(skip)
    .limit(limit)
    .sort({ startDate: -1 })
    .populate('travelers', 'name email')
    .populate('itinerary.timeSlots.supplier', 'name');

  const meta = getPaginationMeta(total, page, limit);

  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: 'Trips fetched successfully',
    data: { items, meta },
  });
});

// ── GET /trips/:id ────────────────────────────────────────────────────────────
export const getTripById = catchAsync(async (req, res, next) => {
  const trip = await Trip.findById(req.params.id)
    .populate('travelers', 'name email phone cpf photo')
    .populate('itinerary.timeSlots.supplier', 'name category country')
    .populate('createdBy', 'email');

  if (!trip) return next(new AppError(404, 'Trip not found'));

  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: 'Trip fetched successfully',
    data: { trip },
  });
});

// ── POST /trips/assets ────────────────────────────────────────────────────────
// Stores one file (hero image or activity attachment); the returned object is then
// saved as part of the trip.
export const uploadTripAsset = catchAsync(async (req, res, next) => {
  if (!req.file) return next(new AppError(400, 'No file was uploaded'));

  const result = await uploadOnCloudinary(req.file.buffer, 'insighttravelbr/trips');

  sendResponse(res, {
    statusCode: 201,
    success: true,
    message: 'File uploaded successfully',
    data: {
      asset: {
        public_id: result.public_id,
        url: result.secure_url,
        filename: originalName(req.file),
      },
    },
  });
});

// ── POST /trips ───────────────────────────────────────────────────────────────
export const createTrip = catchAsync(async (req, res, next) => {
  const trip = new Trip({ ...pickTripFields(req.body), createdBy: req.user._id });

  if (!trip.itinerary.length && trip.startDate && trip.endDate) {
    trip.itinerary = buildItinerary(trip.startDate, trip.endDate);
  }

  await trip.validate(); // before uploading, so an invalid trip leaves no orphan file
  if (req.file) {
    const result = await uploadOnCloudinary(req.file.buffer, 'insighttravelbr/trips');
    trip.heroImage = { public_id: result.public_id, url: result.secure_url };
  }
  await trip.save();

  sendResponse(res, {
    statusCode: 201,
    success: true,
    message: 'Trip created successfully',
    data: { trip },
  });
});

// ── POST /trips/:id/duplicate ─────────────────────────────────────────────────
// The copy starts as a draft so travelers do not see it until it is published.
export const duplicateTrip = catchAsync(async (req, res, next) => {
  const source = await Trip.findById(req.params.id);
  if (!source) return next(new AppError(404, 'Trip not found'));

  const { _id, __v, createdAt, updatedAt, ...copy } = source.toObject({ virtuals: false });
  copy.itinerary = (copy.itinerary ?? []).map(({ _id: _dayId, ...day }) => ({
    ...day,
    timeSlots: day.timeSlots.map(({ _id: _slotId, ...slot }) => slot),
  }));

  const trip = await Trip.create({
    ...copy,
    name: `${source.name || 'Untitled trip'} (Copy)`,
    status: 'Draft',
    createdBy: req.user._id,
  });

  sendResponse(res, {
    statusCode: 201,
    success: true,
    message: 'Trip duplicated successfully',
    data: { trip },
  });
});

// ── PATCH /trips/:id ──────────────────────────────────────────────────────────
export const updateTrip = catchAsync(async (req, res, next) => {
  const trip = await Trip.findById(req.params.id);
  if (!trip) return next(new AppError(404, 'Trip not found'));

  const previousAssets = collectAssetIds(trip);
  trip.set(pickTripFields(req.body));

  await trip.validate();
  if (req.file) {
    const result = await uploadOnCloudinary(req.file.buffer, 'insighttravelbr/trips');
    trip.heroImage = { public_id: result.public_id, url: result.secure_url };
  }
  // pre-save hook re-calculates status from endDate automatically
  await trip.save();

  const currentAssets = new Set(collectAssetIds(trip));
  await releaseAssets(previousAssets.filter((id) => !currentAssets.has(id)));

  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: 'Trip updated successfully',
    data: { trip },
  });
});

// ── DELETE /trips/:id ─────────────────────────────────────────────────────────
export const deleteTrip = catchAsync(async (req, res, next) => {
  const trip = await Trip.findById(req.params.id);
  if (!trip) return next(new AppError(404, 'Trip not found'));

  await trip.deleteOne();
  await releaseAssets(collectAssetIds(trip));

  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: 'Trip deleted successfully',
  });
});

// ── POST /trips/:tripId/days/:dayNumber/timeslots ─────────────────────────────
export const addTimeSlot = catchAsync(async (req, res, next) => {
  const { tripId, dayNumber } = req.params;

  const trip = await Trip.findById(tripId);
  if (!trip) return next(new AppError(404, 'Trip not found'));

  const day = trip.itinerary.find((d) => d.dayNumber === parseInt(dayNumber, 10));
  if (!day) return next(new AppError(404, `Day ${dayNumber} not found in itinerary`));

  const attachments = [];
  if (req.files?.length) {
    for (const file of req.files) {
      const result = await uploadOnCloudinary(file.buffer, 'insighttravelbr/attachments');
      attachments.push({
        public_id: result.public_id,
        url: result.secure_url,
        filename: originalName(file),
      });
    }
  }

  day.timeSlots.push({
    activityTime: req.body.activityTime,
    activityTitle: req.body.activityTitle,
    supplier: req.body.supplier || undefined,
    description: req.body.description,
    order: req.body.order ? parseInt(req.body.order, 10) : 0,
    attachments,
  });

  await trip.save();

  sendResponse(res, {
    statusCode: 201,
    success: true,
    message: 'Time slot added successfully',
    data: { trip },
  });
});

// ── PATCH /trips/:tripId/days/:dayNumber/timeslots/:slotId ───────────────────
export const updateTimeSlot = catchAsync(async (req, res, next) => {
  const { tripId, dayNumber, slotId } = req.params;

  const trip = await Trip.findById(tripId);
  if (!trip) return next(new AppError(404, 'Trip not found'));

  const day = trip.itinerary.find((d) => d.dayNumber === parseInt(dayNumber, 10));
  if (!day) return next(new AppError(404, `Day ${dayNumber} not found in itinerary`));

  const slot = day.timeSlots.id(slotId);
  if (!slot) return next(new AppError(404, 'Time slot not found'));

  ALLOWED_SLOT_FIELDS.forEach((field) => {
    if (req.body[field] !== undefined) slot[field] = req.body[field];
  });

  // Upload any new attachment files
  if (req.files?.length) {
    for (const file of req.files) {
      const result = await uploadOnCloudinary(file.buffer, 'insighttravelbr/attachments');
      slot.attachments.push({
        public_id: result.public_id,
        url: result.secure_url,
        filename: originalName(file),
      });
    }
  }

  // Remove attachments: client sends array of public_ids to delete
  const toRemove = safeParseJSON(req.body.removeAttachments) || [];
  if (toRemove.length) {
    slot.attachments = slot.attachments.filter((a) => !toRemove.includes(a.public_id));
  }

  await trip.save();
  if (toRemove.length) await releaseAssets(toRemove);

  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: 'Time slot updated successfully',
    data: { trip },
  });
});

// ── DELETE /trips/:tripId/days/:dayNumber/timeslots/:slotId ──────────────────
export const deleteTimeSlot = catchAsync(async (req, res, next) => {
  const { tripId, dayNumber, slotId } = req.params;

  const trip = await Trip.findById(tripId);
  if (!trip) return next(new AppError(404, 'Trip not found'));

  const day = trip.itinerary.find((d) => d.dayNumber === parseInt(dayNumber, 10));
  if (!day) return next(new AppError(404, `Day ${dayNumber} not found in itinerary`));

  const slot = day.timeSlots.id(slotId);
  if (!slot) return next(new AppError(404, 'Time slot not found'));

  const slotAssets = (slot.attachments ?? []).map((a) => a.public_id).filter(Boolean);

  slot.deleteOne();
  await trip.save();
  await releaseAssets(slotAssets);

  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: 'Time slot deleted successfully',
  });
});
