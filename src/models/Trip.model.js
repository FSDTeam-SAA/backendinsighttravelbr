import mongoose from 'mongoose';

const { Schema } = mongoose;

export const DESCRIPTION_MAX_LENGTH = 2000;

// Drafts may be saved incomplete; everything else must satisfy the required fields.
// Works for the trip itself and for nested days / time slots.
const unlessDraft = function () {
  const trip = this.ownerDocument?.() ?? this;
  return trip.status !== 'Draft';
};

// Visible length of a rich-text (HTML) value
const plainTextLength = (html = '') =>
  html.replace(/<[^>]*>/g, '').replace(/&(#\d+|\w+);/g, ' ').length;

const getTripStatus = (endDate, now = new Date()) => {
  if (!endDate) return 'Ongoing';
  return endDate < now ? 'End' : 'Ongoing';
};

const appSchema = new Schema(
  {
    appName: { type: String, required: [true, 'App name is required'] },
    iosLink: { type: String },
    androidLink: { type: String },
    websiteLink: { type: String },
  },
  { _id: false }
);

// ── UsefulAppCategorySchema ────────────────────────────────────────────────
const usefulAppCategorySchema = new Schema(
  {
    categoryName: {
      type: String,
      enum: {
        values: [
          'Currency Exchange',
          'Cost of Living',
          'Restaurant Guides',
          'Travel Essentials',
          'Language Translation',
          'Travel Insurance',
        ],
        message: '{VALUE} is not a valid app category',
      },
    },
    icon: { type: String },
    apps: [appSchema],
  },
  { _id: false }
);

// ── DestinationGuidesSchema ────────────────────────────────────────────────
const cityCuriositySchema = new Schema(
  {
    cityName: { type: String },
    description: { type: String },
  },
  { _id: false }
);

const countryGuideSchema = new Schema(
  {
    quickFacts: {
      currency: { type: String },
      language: { type: String },
      religion: { type: String },
      government: { type: String },
    },
    historyAndCulture: { type: String },
    cityCuriosities: [cityCuriositySchema],
  },
  { _id: false }
);

// One guide per trip country
const tripCountryGuideSchema = new Schema(
  {
    country: { type: String, required: true, trim: true },
    quickFacts: {
      currency: { type: String },
      language: { type: String },
      religion: { type: String },
      government: { type: String },
    },
    historyAndCulture: { type: String },
    cityCuriosities: [cityCuriositySchema],
  },
  { _id: false }
);

const destinationGuidesSchema = new Schema(
  {
    fromCountry: countryGuideSchema,
    toCountry: countryGuideSchema,
  },
  { _id: false }
);

// ── TimeSlotSchema ─────────────────────────────────────────────────────────
const timeSlotSchema = new Schema({
  activityTime: {
    type: String,
    required: [unlessDraft, 'Activity time is required'],
  },
  activityTitle: {
    type: String,
    required: [unlessDraft, 'Activity title is required'],
  },
  supplier: {
    type: Schema.Types.ObjectId,
    ref: 'Supplier',
  },
  description: {
    type: String,
    validate: {
      validator: (v) => plainTextLength(v) <= DESCRIPTION_MAX_LENGTH,
      message: `Activity description cannot exceed ${DESCRIPTION_MAX_LENGTH} characters`,
    },
  },
  attachments: [
    {
      public_id: { type: String },
      url: { type: String },
      filename: { type: String },
      _id: false,
    },
  ],
  order: { type: Number, default: 0 },
});

// ── DaySchema ──────────────────────────────────────────────────────────────
const daySchema = new Schema({
  dayNumber: {
    type: Number,
    required: [true, 'Day number is required'],
  },
  date: {
    type: Date,
    required: [true, 'Day date is required'],
  },
  timeSlots: [timeSlotSchema],
});

// ── TripSchema ─────────────────────────────────────────────────────────────
const tripSchema = new Schema(
  {
    heroImage: {
      public_id: { type: String, default: '' },
      url: { type: String, default: '' },
    },
    name: {
      type: String,
      required: [unlessDraft, 'Trip name is required'],
      trim: true,
    },
    countries: [{ type: String, trim: true }],
    // Legacy: first / last entry of `countries`, kept in sync by the pre-validate hook
    fromCountry: { type: String, trim: true },
    toCountry: { type: String, trim: true },
    startDate: {
      type: Date,
      required: [unlessDraft, 'Start date is required'],
    },
    endDate: {
      type: Date,
      required: [unlessDraft, 'End date is required'],
    },
    // Legacy: always equal to startDate
    departureDate: { type: Date },
    // Optional: drives the departure countdown in the traveler app
    departureTime: { type: String },
    travelers: [
      {
        type: Schema.Types.ObjectId,
        ref: 'Traveler',
      },
    ],
    status: {
      type: String,
      enum: ['Draft', 'Ongoing', 'End'],
      default: 'Ongoing',
    },
    itinerary: [daySchema],
    countryGuides: [tripCountryGuideSchema],
    // Legacy: guides of the first / last country, kept in sync by the pre-validate hook
    destinationGuides: destinationGuidesSchema,
    usefulApps: [usefulAppCategorySchema],
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
    },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

// Virtual: always returns real-time computed status based on endDate
tripSchema.virtual('currentStatus').get(function () {
  return this.status === 'Draft' ? 'Draft' : getTripStatus(this.endDate);
});

// Trips created before multi-country support only have fromCountry / toCountry
tripSchema.post('init', function () {
  if (this.isSelected('countries') && !this.countries?.length) {
    this.countries = [...new Set([this.fromCountry, this.toCountry].filter(Boolean))];
  }
  if (this.isSelected('countryGuides') && !this.countryGuides?.length && this.destinationGuides) {
    const { fromCountry, toCountry } = this.toObject({ virtuals: false }).destinationGuides;
    const guides = [];
    if (this.fromCountry && fromCountry) guides.push({ ...fromCountry, country: this.fromCountry });
    if (this.toCountry && toCountry && this.toCountry !== this.fromCountry) {
      guides.push({ ...toCountry, country: this.toCountry });
    }
    this.countryGuides = guides;
  }
});

tripSchema.pre('validate', function () {
  if (this.status !== 'Draft') {
    if (!this.countries.length) this.invalidate('countries', 'At least one country is required');
    if (this.startDate && this.endDate && this.endDate < this.startDate) {
      this.invalidate('endDate', 'End date cannot be before the start date');
    }
  }

  // Keep the legacy fields readable for older app versions
  const first = this.countries[0];
  const last = this.countries[this.countries.length - 1];
  const guideFor = (country) =>
    this.countryGuides.find((g) => g.country === country)?.toObject({ virtuals: false });
  this.fromCountry = first;
  this.toCountry = last;
  this.departureDate = this.startDate;
  this.destinationGuides = { fromCountry: guideFor(first), toCountry: guideFor(last) };
});

// Pre-save: sync persisted status field with endDate so DB queries stay accurate
tripSchema.pre('save', function () {
  if (this.status !== 'Draft') this.status = getTripStatus(this.endDate);
});

// Pre-find: ensure status is always current when querying
// Keeps persisted status accurate for range/filter queries without extra round-trips
tripSchema.pre(/^find/, function () {
  // Capture one timestamp for the whole query so all returned docs use the same cutoff.
  this._autoStatusUpdate = new Date();
});

tripSchema.post(/^find/, function (docs) {
  if (!docs) return;
  const now = this._autoStatusUpdate ?? new Date();
  const list = Array.isArray(docs) ? docs : [docs];
  list.forEach((doc) => {
    if (doc && doc.status !== 'Draft') {
      doc.status = getTripStatus(doc.endDate, now);
    }
  });
});

// Indexes
tripSchema.index({ status: 1 });
tripSchema.index({ startDate: -1 });

const Trip = mongoose.model('Trip', tripSchema);

export default Trip;
