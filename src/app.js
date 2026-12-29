import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import morgan from 'morgan';
import router from './mainRoute/index.js';
import globalErrorHandler from './errors/globalErrorHandler.js';
import AppError from './utils/AppError.js';
import { apiLimiter } from './middleware/rateLimiter.middleware.js';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

const app = express();

app.set('trust proxy', true);

app.use(helmet());

app.use(
  cors({
    origin: 'https://admin.goinsight.app',
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  })
);

app.use(morgan(':method :url :status :response-time ms'));

// Trips are saved as one JSON document (itinerary + guides), so allow more than the 100kb default
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

// Global rate limit — tighter per-resource limits are applied in individual routers
// app.use(apiLimiter);

// Root health check
app.get('/', (req, res) =>
  res.status(200).json({ status: 'ok', message: 'Insight Travel API is running' })
);

// Versioned health check (full metadata)
app.get('/api/v1/health', (req, res) =>
  res.status(200).json({
    status: 'ok',
    uptime: process.uptime(),
    timestamp: new Date(),
  })
);

app.use('/api/v1', router);

// 404 — must come after all routes (app.use catches every method in Express 5)
app.use((req, res, next) =>
  next(new AppError(404, `Route ${req.originalUrl} not found`))
);

app.use(globalErrorHandler);

export default app;
