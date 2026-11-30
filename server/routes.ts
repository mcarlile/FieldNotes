import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { insertFieldNoteSchema, insertPhotoSchema, insertVideoClipSchema, insertExpeditionSchema, type TripPlayback } from "@shared/schema";
import { ObjectStorageService, ObjectNotFoundError, objectStorageService } from "./objectStorage";
import { extractExifData, extractExifFromBuffer } from "./exif-extractor";
import { isVideoProcessingActive, reprocessVideoClip } from "./videoProcessor";
import { resolveClipCoordinates } from "@shared/gpx-utils";
import { validateTripPhotos, MAX_TRIP_PHOTOS } from "@shared/photo-limit";
import { clipStartFromRecording, routeStartOf } from "@shared/clip-timing";
import { requireAuth } from "./middlewares/clerkAuth";
import multer from 'multer';
import * as fs from 'fs';
import * as path from 'path';

import * as crypto from 'crypto';
import { createClipWithCoordinates, tripDurationSeconds } from "./trailcam";
import { gpxDataTimes, inboxTripGpxData, timedTripFields } from "./tripTimestamps";
import { listGpxData } from "./tripListGpx";
import { generateApiToken } from "./apiTokens";
import { registerMcpRoutes } from "./mcp";
import { getValidStravaToken, stravaFetch, buildGpxFromActivity, importGpxToInbox } from "./strava";

const CHUNK_UPLOAD_DIR = '/tmp/video-chunks';
const CHUNK_SIZE = 10 * 1024 * 1024; // 10MB
const MAX_VIDEO_SIZE = 1.5 * 1024 * 1024 * 1024; // 1.5GB
const MAX_CHUNKS = 200; // 200 chunks * 10MB = 2GB max
// An upload is dropped after this long without a chunk, so a large file on a
// slow connection isn't cut off while it's still arriving.
const UPLOAD_IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
const UPLOAD_TOKEN_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours token validity
const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
const RATE_LIMIT_MAX_REQUESTS = 100; // 100 requests per minute per IP
const MAX_CONCURRENT_UPLOADS_PER_IP = 6;

// Secret for signing upload tokens (in production, use env variable)
const UPLOAD_TOKEN_SECRET = process.env.UPLOAD_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');

// Cleanup old uploads periodically
const activeUploads = new Map<string, {
  lastActivity: number;
  // 0 until the first chunk says how many there are.
  totalChunks: number;
  receivedChunks: Set<number>;
  token: string;
  ip: string;
}>();

// Valid upload tokens
const validTokens = new Map<string, { uploadKey: string; expiresAt: number; ip: string }>();

// Rate limiting by IP
const rateLimitMap = new Map<string, { count: number; windowStart: number }>();

// Concurrent uploads by IP
const uploadsPerIP = new Map<string, Set<string>>();
// `mobile` states were started by the iOS app, which has no Clerk cookie in
// its browser sheet; the state nonce itself identifies the user there.
const stravaOAuthStates = new Map<string, { userId: string; createdAt: number; mobile?: boolean }>();

if (!fs.existsSync(CHUNK_UPLOAD_DIR)) {
  fs.mkdirSync(CHUNK_UPLOAD_DIR, { recursive: true });
}

// Generate a signed upload token
function generateUploadToken(uploadKey: string, ip: string): string {
  const payload = JSON.stringify({ uploadKey, ip, exp: Date.now() + UPLOAD_TOKEN_TTL_MS });
  const signature = crypto.createHmac('sha256', UPLOAD_TOKEN_SECRET).update(payload).digest('hex');
  return Buffer.from(payload).toString('base64') + '.' + signature;
}

// Verify and decode an upload token
function verifyUploadToken(token: string, ip: string): { uploadKey: string } | null {
  try {
    const [payloadB64, signature] = token.split('.');
    if (!payloadB64 || !signature) return null;

    const payload = Buffer.from(payloadB64, 'base64').toString();
    const expectedSignature = crypto.createHmac('sha256', UPLOAD_TOKEN_SECRET).update(payload).digest('hex');

    if (signature !== expectedSignature) return null;

    const data = JSON.parse(payload);
    if (Date.now() > data.exp) return null;
    if (data.ip !== ip) return null;

    return { uploadKey: data.uploadKey };
  } catch {
    return null;
  }
}

// Check rate limit
function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = rateLimitMap.get(ip);

  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    rateLimitMap.set(ip, { count: 1, windowStart: now });
    return true;
  }

  if (entry.count >= RATE_LIMIT_MAX_REQUESTS) {
    return false;
  }

  entry.count++;
  return true;
}

// Clean up stale uploads on startup and periodically
function cleanupStaleUploads() {
  const now = Date.now();
  const uploadEntries = Array.from(activeUploads.entries());
  for (const [key, data] of uploadEntries) {
    if (now - data.lastActivity > UPLOAD_IDLE_TIMEOUT_MS) {
      const chunkDir = path.join(CHUNK_UPLOAD_DIR, key);
      if (fs.existsSync(chunkDir)) {
        fs.rmSync(chunkDir, { recursive: true, force: true });
      }

      // Clean up IP tracking
      const ipUploads = uploadsPerIP.get(data.ip);
      if (ipUploads) {
        ipUploads.delete(key);
        if (ipUploads.size === 0) {
          uploadsPerIP.delete(data.ip);
        }
      }

      activeUploads.delete(key);
      console.log(`Cleaned up stale upload: ${key}`);
    }
  }

  // Clean up expired tokens
  const tokenEntries = Array.from(validTokens.entries());
  for (const [token, data] of tokenEntries) {
    if (now > data.expiresAt) {
      validTokens.delete(token);
    }
  }

  for (const [state, data] of Array.from(stravaOAuthStates.entries())) {
    if (now - data.createdAt > 10 * 60 * 1000) {
      stravaOAuthStates.delete(state);
    }
  }
}
setInterval(cleanupStaleUploads, 5 * 60 * 1000); // Run every 5 minutes

export async function registerRoutes(app: Express): Promise<Server> {
  async function getOwnedFieldNote(id: string, userId: string) {
    const note = await storage.getFieldNoteById(id);
    return note?.userId === userId ? note : undefined;
  }

  async function getOwnedExpedition(id: string, userId: string) {
    const expedition = await storage.getExpeditionById(id);
    return expedition?.userId === userId ? expedition : undefined;
  }

  async function ownsEveryFieldNote(userId: string, fieldNoteIds: string[]) {
    const uniqueIds = Array.from(new Set(fieldNoteIds));
    if (uniqueIds.length !== fieldNoteIds.length) return false;
    const notes = await Promise.all(uniqueIds.map((id) => getOwnedFieldNote(id, userId)));
    return notes.every(Boolean);
  }

  // Current user profile is resolved through the Clerk-authenticated local user.
  app.get("/api/me", requireAuth, async (req: any, res) => {
    res.json(req.dbUser);
  });

  // Personal API tokens for integrations such as Claude. Tokens can only be
  // managed from a signed-in browser session, so a token can't mint others.
  const requireSession = (req: any, res: any, next: any) =>
    req.authMethod === "session" ? next() : res.status(403).json({ message: "Sign in on the web to manage tokens" });

  app.get("/api/api-tokens", requireAuth, requireSession, async (req: any, res) => {
    res.json(await storage.listApiTokens(req.dbUser.id));
  });

  app.post("/api/api-tokens", requireAuth, requireSession, async (req: any, res) => {
    const name = typeof req.body?.name === "string" ? req.body.name.trim().slice(0, 80) : "";
    if (!name) {
      return res.status(400).json({ message: "Token name is required" });
    }
    const { token, tokenHash, tokenPrefix } = generateApiToken();
    const summary = await storage.createApiToken(req.dbUser.id, name, tokenHash, tokenPrefix);
    // The plaintext token is returned once and never stored.
    res.status(201).json({ ...summary, token });
  });

  app.delete("/api/api-tokens/:id", requireAuth, requireSession, async (req: any, res) => {
    const deleted = await storage.deleteApiToken(req.dbUser.id, req.params.id);
    if (!deleted) {
      return res.status(404).json({ message: "Token not found" });
    }
    res.status(204).send();
  });

  // Backwards-compatible native entry point. Authentication is performed by
  // Clerk; the callback only exchanges the verified Clerk browser session for
  // the revocable mobile token used by the existing iOS and Expo clients.
  app.get("/api/login", (req, res) => {
    if (req.query.redirectTo !== "mobile") {
      return res.redirect("/sign-in");
    }
    // Relative on purpose: behind Replit's proxy req.protocol is "http", and
    // Clerk drops an http:// redirect_url on the https site as a foreign
    // origin, sending the sign-in sheet to the dashboard instead.
    res.redirect(`/sign-in?redirect_url=${encodeURIComponent("/api/mobile-auth/callback")}`);
  });

  app.get("/api/mobile-auth/callback", requireAuth, async (req: any, res) => {
    const token = crypto.randomBytes(48).toString("hex");
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await storage.createMobileToken(req.dbUser.id, token, expiresAt);
    res.redirect(`bigmiles://auth?token=${encodeURIComponent(token)}`);
  });

  app.delete("/api/auth/mobile-logout", requireAuth, async (req: any, res) => {
    await storage.deleteMobileTokensByUser(req.dbUser.id);
    res.status(204).send();
  });

  // Get all field notes with optional filters (includes photo count)
  app.get("/api/field-notes", requireAuth, async (req: any, res) => {
    try {
      const { search, tripType, sortOrder, media } = req.query;
      const fieldNotes = (await storage.getFieldNotes({
        search: search as string,
        tripType: tripType as string,
        sortOrder: sortOrder as 'recent' | 'oldest' | 'name',
        userId: req.dbUser.id,
        slimGpx: true,
      }));

      // Every trip carries its photo and video counts; ?media=photos or
      // ?media=videos keeps only the trips that have some.
      const counts = await storage.getTripMediaCounts(fieldNotes.map((note) => note.id));
      const fieldNotesWithCounts = fieldNotes
        .map((note) => ({
          ...note,
          gpxData: listGpxData(note.gpxData),
          ...(counts.get(note.id) ?? { photoCount: 0, videoCount: 0 }),
        }))
        .filter((note) =>
          media === "photos" ? note.photoCount > 0 : media === "videos" ? note.videoCount > 0 : true,
        );

      res.json(fieldNotesWithCounts);
    } catch (error) {
      console.error("Error fetching field notes:", error);
      res.status(500).json({ message: "Failed to fetch field notes" });
    }
  });

  // Get specific field note by ID with photos included
  app.get("/api/field-notes/:id", requireAuth, async (req: any, res) => {
    try {
      const { id } = req.params;
      const fieldNote = await getOwnedFieldNote(id, req.dbUser.id);
      if (!fieldNote) {
        return res.status(404).json({ message: "Field note not found" });
      }

      // Also fetch photos and video clips in the same request to reduce round trips
      const [photos, videoClips] = await Promise.all([
        storage.getPhotosByFieldNoteId(id),
        storage.getVideoClipsByTripId(id),
      ]);
      const fieldNoteWithPhotos = {
        ...fieldNote,
        photos,
        videoClips,
        photoCount: photos.length,
        videoCount: videoClips.length,
      };

      // Add cache headers for better performance
      res.set('Cache-Control', 'private, max-age=300'); // user-scoped, 5 minutes
      res.json(fieldNoteWithPhotos);
    } catch (error) {
      console.error("Error fetching field note:", error);
      res.status(500).json({ message: "Failed to fetch field note" });
    }
  });

  // Get photos for a specific field note
  app.get("/api/field-notes/:id/photos", requireAuth, async (req: any, res) => {
    try {
      const { id } = req.params;
      if (!await getOwnedFieldNote(id, req.dbUser.id)) {
        return res.status(404).json({ message: "Field note not found" });
      }
      const photos = await storage.getPhotosByFieldNoteId(id);
      res.json(photos);
    } catch (error) {
      console.error("Error fetching photos:", error);
      res.status(500).json({ message: "Failed to fetch photos" });
    }
  });

  // Every photo with GPS on the user's trips, for photo pins on the heat map.
  // Registered before /api/photos/:id so "map" isn't read as a photo id.
  app.get("/api/photos/map", requireAuth, async (req: any, res) => {
    try {
      const mapPhotos = await storage.getMapPhotosForUser(req.dbUser.id);
      res.set('Cache-Control', 'private, max-age=60');
      res.json(mapPhotos);
    } catch (error) {
      console.error("Error fetching map photos:", error);
      res.status(500).json({ message: "Failed to fetch map photos" });
    }
  });

  // Get specific photo by ID
  app.get("/api/photos/:id", requireAuth, async (req: any, res) => {
    try {
      const { id } = req.params;
      const photo = await storage.getPhotoById(id);
      if (!photo) {
        return res.status(404).json({ message: "Photo not found" });
      }
      if (!await getOwnedFieldNote(photo.fieldNoteId, req.dbUser.id)) {
        return res.status(404).json({ message: "Photo not found" });
      }
      res.json(photo);
    } catch (error) {
      console.error("Error fetching photo:", error);
      res.status(500).json({ message: "Failed to fetch photo" });
    }
  });

  // Extract EXIF data from an uploaded photo with optimized limits
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: 50 * 1024 * 1024, // 50MB limit
      files: 1,
      fieldSize: 1024 * 1024, // 1MB field limit
      fields: 10 // Max 10 fields
    },
    fileFilter: (_req, file, cb) => {
      // Only accept image files
      if (file.mimetype.startsWith('image/')) {
        cb(null, true);
      } else {
        cb(null, false);
      }
    }
  });

  app.post("/api/photos/extract-exif", upload.single('photo'), async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: "No photo file provided" });
      }

      console.log(`Extracting EXIF from uploaded file: ${req.file.originalname} (${req.file.size} bytes)`);

      // Add timeout for EXIF processing
      const exifData = await Promise.race([
        extractExifFromBuffer(req.file.buffer, req.file.originalname),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('EXIF extraction timeout')), 10000)
        )
      ]);

      res.json({
        filename: req.file.originalname,
        fileSize: `${Math.round(req.file.size / 1024)} KB`,
        ...exifData
      });
    } catch (error: unknown) {
      console.error("Error extracting EXIF from uploaded photo:", error);
      if (error instanceof Error && error.message === 'EXIF extraction timeout') {
        res.status(408).json({ message: "EXIF extraction timed out" });
      } else {
        res.status(500).json({ message: "Failed to extract EXIF data" });
      }
    }
  });

  // Extract EXIF data from an existing photo URL
  app.post("/api/photos/extract-exif-from-url", async (req, res) => {
    try {
      const { photoUrl } = req.body;
      if (!photoUrl) {
        return res.status(400).json({ message: "Photo URL is required" });
      }

      console.log(`Extracting EXIF from photo URL: ${photoUrl}`);
      const exifData = await extractExifData(photoUrl);

      res.json(exifData);
    } catch (error) {
      console.error("Error extracting EXIF from photo URL:", error);
      res.status(500).json({ message: "Failed to extract EXIF data" });
    }
  });

  // Update all existing photos with EXIF data
  app.post("/api/photos/update-all-exif", async (req, res) => {
    try {
      console.log('Starting batch EXIF extraction for all photos...');

      // Get all photos without EXIF data
      const photos = await storage.getPhotosByFieldNoteId('');
      const photosWithoutExif = photos.filter(p => !p.camera);

      console.log(`Found ${photosWithoutExif.length} photos without EXIF data`);

      let successCount = 0;
      let errorCount = 0;

      for (const photo of photosWithoutExif) {
        try {
          console.log(`Processing ${photo.filename}...`);
          const exifData = await extractExifData(photo.url);

          if (Object.keys(exifData).length > 0) {
            await storage.updatePhoto(photo.id, {
              latitude: exifData.latitude,
              longitude: exifData.longitude,
              elevation: exifData.elevation,
              timestamp: exifData.timestamp,
              camera: exifData.camera,
              lens: exifData.lens,
              aperture: exifData.aperture,
              shutterSpeed: exifData.shutterSpeed,
              iso: exifData.iso,
              focalLength: exifData.focalLength,
              fileSize: exifData.fileSize
            });
            console.log(`✓ Updated ${photo.filename}`);
            successCount++;
          }
        } catch (error) {
          console.error(`Error updating ${photo.filename}:`, error);
          errorCount++;
        }
      }

      res.json({
        message: `EXIF extraction complete`,
        processed: photosWithoutExif.length,
        successful: successCount,
        errors: errorCount
      });
    } catch (error) {
      console.error("Error updating photos with EXIF:", error);
      res.status(500).json({ message: "Failed to update photos with EXIF data" });
    }
  });

  // Create new field note
  app.post("/api/field-notes", requireAuth, async (req: any, res) => {
    try {
      // Extract photos from the request body
      const { photos: photosData, ...fieldNoteData } = req.body;
      const photoError = validateTripPhotos(photosData);
      if (photoError) return res.status(400).json({ message: photoError });

      // Convert string date to Date object
      const bodyWithDate = {
        ...fieldNoteData,
        date: fieldNoteData.date ? new Date(fieldNoteData.date) : undefined
      };

      const result = insertFieldNoteSchema.safeParse(bodyWithDate);
      if (!result.success) {
        return res.status(400).json({
          message: "Invalid field note data",
          errors: result.error.errors
        });
      }

      const fieldNote = await storage.createFieldNote({
        ...gpxDataTimes(result.data.gpxData),
        ...result.data,
        userId: req.dbUser.id,
      });

      // Create photos if provided
      if (photosData && Array.isArray(photosData)) {
        await storage.updateFieldNotePhotos(fieldNote.id, photosData);
      }

      res.status(201).json(fieldNote);
    } catch (error) {
      console.error("Error creating field note:", error);
      res.status(500).json({ message: "Failed to create field note" });
    }
  });

  // Update field note
  app.put("/api/field-notes/:id", requireAuth, async (req: any, res) => {
    try {
      const { id } = req.params;
      if (!await getOwnedFieldNote(id, req.dbUser.id)) {
        return res.status(404).json({ message: "Field note not found" });
      }

      // Extract photos from the request body
      const { photos: photosData, userId: _ignoredUserId, ...fieldNoteData } = req.body;
      const existingPhotoIds = photosData === undefined
        ? []
        : (await storage.getPhotosByFieldNoteId(id)).map((photo) => photo.id);
      const photoError = validateTripPhotos(photosData, existingPhotoIds);
      if (photoError) return res.status(400).json({ message: photoError });

      // Convert string date to Date object
      const bodyWithDate = {
        ...fieldNoteData,
        date: fieldNoteData.date ? new Date(fieldNoteData.date) : undefined
      };

      const result = insertFieldNoteSchema.safeParse(bodyWithDate);
      if (!result.success) {
        return res.status(400).json({
          message: "Invalid field note data",
          errors: result.error.errors
        });
      }

      // A route with times brings its own start and end, so clips can be placed by time.
      const times = result.data.gpxData !== undefined ? gpxDataTimes(result.data.gpxData) ?? {} : {};

      // Update the field note
      const fieldNote = await storage.updateFieldNote(id, { ...result.data, ...times });
      if (!fieldNote) {
        return res.status(404).json({ message: "Field note not found" });
      }

      // Update photos if provided
      if (photosData && Array.isArray(photosData)) {
        await storage.updateFieldNotePhotos(id, photosData);
      }

      res.json(fieldNote);
    } catch (error) {
      console.error("Error updating field note:", error);
      res.status(500).json({ message: "Failed to update field note" });
    }
  });

  // Link a Strava activity/route to an existing field note
  app.post("/api/field-notes/:id/strava", requireAuth, async (req: any, res) => {
    try {
      const { id } = req.params;
      const { stravaId, stravaSource } = req.body;
      if (!stravaId || !stravaSource) {
        return res.status(400).json({ message: "stravaId and stravaSource are required" });
      }
      const validSources = ["strava-activity", "strava-route"];
      if (!validSources.includes(stravaSource)) {
        return res.status(400).json({ message: "stravaSource must be strava-activity or strava-route" });
      }
      const fieldNote = await getOwnedFieldNote(id, req.dbUser.id);
      if (!fieldNote) {
        return res.status(404).json({ message: "Field note not found" });
      }
      const updated = await storage.updateFieldNote(id, {
        stravaId: String(stravaId),
        stravaSource,
      });
      res.json(updated);
    } catch (error) {
      console.error("Error linking Strava to field note:", error);
      res.status(500).json({ message: "Failed to link Strava" });
    }
  });

  // Delete field note
  app.delete("/api/field-notes/:id", requireAuth, async (req: any, res) => {
    try {
      const { id } = req.params;
      if (!await getOwnedFieldNote(id, req.dbUser.id)) {
        return res.status(404).json({ message: "Field note not found" });
      }
      const deleted = await storage.deleteFieldNote(id);
      if (!deleted) {
        return res.status(404).json({ message: "Field note not found" });
      }

      res.status(204).send();
    } catch (error) {
      console.error("Error deleting field note:", error);
      res.status(500).json({ message: "Failed to delete field note" });
    }
  });

  // Object Storage endpoints for photo uploads
  // Note: objectStorageService is imported from ./objectStorage

  // Endpoint to get upload URL for photos (both POST and PUT for compatibility)
  app.post("/api/photos/upload", requireAuth, async (req, res) => {
    try {
      const uploadURL = await objectStorageService.getObjectEntityUploadURL();
      res.json({ uploadURL });
    } catch (error) {
      console.error("Error getting upload URL:", error);
      res.status(500).json({ error: "Failed to get upload URL" });
    }
  });

  // Generic object storage upload endpoint (for videos and other files)
  app.post("/api/objects/upload", requireAuth, async (req, res) => {
    try {
      const uploadURL = await objectStorageService.getObjectEntityUploadURL();
      res.json({ uploadURL });
    } catch (error) {
      console.error("Error getting upload URL:", error);
      res.status(500).json({ error: "Failed to get upload URL" });
    }
  });

  // Remove the PUT endpoint as it conflicts with Vite routing
  // The POST endpoint above handles upload URL requests

  // Endpoint to create photo record after upload and extract EXIF data
  app.post("/api/photos", requireAuth, async (req: any, res) => {
    try {
      const validatedData = insertPhotoSchema.parse(req.body);
      if (!await getOwnedFieldNote(validatedData.fieldNoteId, req.dbUser.id)) {
        return res.status(404).json({ message: "Field note not found" });
      }

      // Normalize the URL if it's a full storage URL
      if (validatedData.url) {
        validatedData.url = objectStorageService.normalizeObjectEntityPath(validatedData.url);
      }

      // Verify the uploaded object exists before creating the database record
      // This prevents orphaned DB records when uploads fail
      const objectExists = await objectStorageService.verifyObjectExists(validatedData.url);
      if (!objectExists) {
        console.error(`Upload verification failed: Object not found at ${validatedData.url}`);
        return res.status(400).json({
          error: "Upload verification failed",
          message: "The uploaded file could not be verified. Please try uploading again."
        });
      }

      // Create the photo record after verifying the upload
      const photo = await storage.createPhotoWithinLimit(validatedData);
      if (!photo) {
        return res.status(400).json({ message: `A trip can have at most ${MAX_TRIP_PHOTOS} photos` });
      }
      res.status(201).json(photo);

      // Process EXIF data asynchronously in the background
      // This prevents blocking the response and improves upload performance
      setImmediate(async () => {
        try {
          console.log(`Background EXIF processing for photo: ${photo.url}`);

          const exifData = await Promise.race([
            extractExifData(photo.url),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('Background EXIF extraction timeout')), 30000)
            )
          ]);

          if (Object.keys(exifData).length > 0) {
            console.log(`Background EXIF data found for ${photo.id}:`, exifData);

            // Only update fields the server actually extracted, so we don't
            // overwrite client-supplied EXIF (e.g. lat/lng) with undefined
            // when the 64KB EXIF window misses some values.
            const updates: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(exifData)) {
              if (value !== undefined && value !== null) {
                updates[key] = value;
              }
            }

            if (Object.keys(updates).length > 0) {
              await storage.updatePhoto(photo.id, updates);
            }

            console.log(`Background EXIF processing complete for photo: ${photo.id}`);
          }
        } catch (exifError: unknown) {
          const errorMessage = exifError instanceof Error ? exifError.message : 'Unknown error';
          console.warn(`Background EXIF processing failed for photo ${photo.url}:`, errorMessage);
        }
      });
    } catch (error) {
      console.error("Error creating photo:", error);
      res.status(500).json({ error: "Failed to create photo" });
    }
  });

  // Endpoint to serve uploaded photos
  app.get("/objects/:objectPath(*)", async (req, res) => {
    try {
      const objectFile = await objectStorageService.getObjectEntityFile(req.path);
      await objectStorageService.downloadObject(objectFile, res);
    } catch (error) {
      console.error(`Error serving photo ${req.path}:`, error);
      if (error instanceof ObjectNotFoundError) {
        // Return a placeholder image or proper 404 response
        return res.status(404).json({ error: "Photo not found", path: req.path });
      }
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Endpoint to serve public assets
  app.get("/public-objects/:filePath(*)", async (req, res) => {
    const filePath = req.params.filePath;
    try {
      const file = await objectStorageService.searchPublicObject(filePath);
      if (!file) {
        return res.status(404).json({ error: "File not found" });
      }
      await objectStorageService.downloadObject(file, res);
    } catch (error) {
      console.error("Error searching for public object:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // =============== TrailCam Studio API Routes ===============

  // MCP endpoint so Claude can create projects and add clips for the user
  registerMcpRoutes(app);

  // Video playback settings for a trip with clips: the sync offset that
  // lines the camera clock up with the GPS clock, and the follow-cam angle
  // set in calibrate mode (null goes back to the default chase-cam).
  app.put("/api/field-notes/:id/playback", requireAuth, async (req: any, res) => {
    try {
      if (!await getOwnedFieldNote(req.params.id, req.dbUser.id)) {
        return res.status(404).json({ message: "Field note not found" });
      }
      const round = (n: number) => Math.round(n * 100) / 100;
      const patch: TripPlayback = {};
      if (req.body?.syncOffsetSeconds !== undefined) {
        const offset = Number(req.body.syncOffsetSeconds);
        if (!Number.isFinite(offset) || Math.abs(offset) > 3600) {
          return res.status(400).json({ message: "syncOffsetSeconds must be a number of seconds within ±3600" });
        }
        patch.syncOffsetSeconds = round(offset);
      }
      if (req.body?.cameraAngle !== undefined) {
        const angle = req.body.cameraAngle;
        if (angle === null) {
          patch.cameraAngle = null;
        } else {
          const pitch = Number(angle?.pitch);
          const zoom = Number(angle?.zoom);
          const bearingOffset = Number(angle?.bearingOffset);
          if (
            !Number.isFinite(pitch) || pitch < 0 || pitch > 85 ||
            !Number.isFinite(zoom) || zoom < 1 || zoom > 22 ||
            !Number.isFinite(bearingOffset) || Math.abs(bearingOffset) > 180
          ) {
            return res.status(400).json({ message: "cameraAngle needs pitch 0–85, zoom 1–22 and bearingOffset within ±180" });
          }
          patch.cameraAngle = { pitch: round(pitch), zoom: round(zoom), bearingOffset: round(bearingOffset) };
        }
      }
      const trip = await storage.updateTripPlayback(req.params.id, patch);
      res.json(trip);
    } catch (error) {
      console.error("Error updating trip playback:", error);
      res.status(500).json({ message: "Failed to update playback settings" });
    }
  });

  // A clip is reachable only through a trip its caller owns.
  async function getOwnedClip(id: string, userId: string) {
    const clip = await storage.getVideoClipById(id);
    if (!clip?.fieldNoteId) return undefined;
    return (await getOwnedFieldNote(clip.fieldNoteId, userId)) ? clip : undefined;
  }

  // Get the video clips on a trip. `projectId` is the name the Studio used
  // before projects became trips; the ids are the same.
  app.get("/api/video-clips", requireAuth, async (req: any, res) => {
    try {
      const tripId = (req.query.tripId ?? req.query.projectId) as string | undefined;
      if (!tripId) {
        return res.status(400).json({ message: "tripId is required" });
      }
      if (!await getOwnedFieldNote(tripId, req.dbUser.id)) {
        return res.status(404).json({ message: "Field note not found" });
      }
      const clips = await storage.getVideoClipsByTripId(tripId);
      // processingActive lets the studio tell a clip waiting its turn from
      // one whose job died, which it offers to retry.
      res.json(clips.map((clip) => ({ ...clip, processingActive: isVideoProcessingActive(clip.id) })));
    } catch (error) {
      console.error("Error fetching video clips:", error);
      res.status(500).json({ message: "Failed to fetch video clips" });
    }
  });

  // Get specific video clip by ID
  app.get("/api/video-clips/:id", requireAuth, async (req: any, res) => {
    try {
      const clip = await getOwnedClip(req.params.id, req.dbUser.id);
      if (!clip) {
        return res.status(404).json({ message: "Video clip not found" });
      }
      res.json(clip);
    } catch (error) {
      console.error("Error fetching video clip:", error);
      res.status(500).json({ message: "Failed to fetch video clip" });
    }
  });

  // Add a video clip to a trip
  app.post("/api/video-clips", requireAuth, async (req: any, res) => {
    try {
      const tripId = req.body?.fieldNoteId ?? req.body?.projectId;
      if (typeof tripId !== "string") {
        return res.status(404).json({ message: "Field note not found" });
      }
      const trip = await getOwnedFieldNote(tripId, req.dbUser.id);
      if (!trip) {
        return res.status(404).json({ message: "Field note not found" });
      }
      // The apps can send only the clip's recording time and length (and a
      // signed upload URL); the server places it on the route.
      const body = { ...req.body };
      if (body.startTime === undefined && typeof body.duration === "number") {
        body.startTime = clipStartFromRecording(body.recordedAt, routeStartOf(trip));
        body.endTime = body.startTime + body.duration;
      }
      delete body.recordedAt;
      if (typeof body.url === "string") body.url = objectStorageService.normalizeObjectEntityPath(body.url);
      const validatedData = insertVideoClipSchema.parse({ ...body, projectId: null, fieldNoteId: tripId });
      const clip = await createClipWithCoordinates({ ...validatedData, fieldNoteId: tripId });
      res.status(201).json(clip);
    } catch (error) {
      console.error("Error creating video clip:", error);
      res.status(400).json({ message: "Failed to create video clip" });
    }
  });

  // Update video clip. It stays on its trip.
  app.put("/api/video-clips/:id", requireAuth, async (req: any, res) => {
    try {
      const { id } = req.params;
      if (!await getOwnedClip(id, req.dbUser.id)) {
        return res.status(404).json({ message: "Video clip not found" });
      }
      const { projectId: _projectId, fieldNoteId: _fieldNoteId, ...updates } = insertVideoClipSchema.partial().parse(req.body);
      const clip = await storage.updateVideoClip(id, updates);
      if (!clip) {
        return res.status(404).json({ message: "Video clip not found" });
      }
      res.json(clip);
    } catch (error) {
      console.error("Error updating video clip:", error);
      res.status(400).json({ message: "Failed to update video clip" });
    }
  });

  // Recalculate GPS coordinates for a video clip
  app.post("/api/video-clips/:id/recalculate-coordinates", requireAuth, async (req: any, res) => {
    try {
      const { id } = req.params;
      const clip = await getOwnedClip(id, req.dbUser.id);

      if (!clip?.fieldNoteId) {
        return res.status(404).json({ message: "Video clip not found" });
      }

      const trip = await storage.getFieldNoteById(clip.fieldNoteId);
      if (!trip?.gpxData) {
        return res.status(400).json({ message: "Trip has no GPX data" });
      }

      const coords = resolveClipCoordinates(
        trip.gpxData,
        clip.startTime,
        clip.endTime,
        tripDurationSeconds(trip) ?? undefined
      );

      console.log(`Recalculated clip ${id} coordinates: start(${coords.startLatitude}, ${coords.startLongitude}), end(${coords.endLatitude}, ${coords.endLongitude})`);

      const updatedClip = await storage.updateVideoClip(id, {
        startLatitude: coords.startLatitude,
        startLongitude: coords.startLongitude,
        endLatitude: coords.endLatitude,
        endLongitude: coords.endLongitude,
      });

      res.json(updatedClip);
    } catch (error) {
      console.error("Error recalculating coordinates:", error);
      res.status(500).json({ message: "Failed to recalculate coordinates" });
    }
  });

  // Delete video clip
  app.delete("/api/video-clips/:id", requireAuth, async (req: any, res) => {
    try {
      const { id } = req.params;
      if (!await getOwnedClip(id, req.dbUser.id)) {
        return res.status(404).json({ message: "Video clip not found" });
      }
      const deleted = await storage.deleteVideoClip(id);
      if (!deleted) {
        return res.status(404).json({ message: "Video clip not found" });
      }
      res.status(204).end();
    } catch (error) {
      console.error("Error deleting video clip:", error);
      res.status(500).json({ message: "Failed to delete video clip" });
    }
  });

  // Stream video clip (serves the video for browser playback)
  // Long enough to watch and seek a clip without the link expiring.
  const VIDEO_URL_TTL_SECONDS = 6 * 60 * 60;

  app.get("/api/video-clips/:id/stream", async (req, res) => {
    try {
      const { id } = req.params;
      const clip = await storage.getVideoClipById(id);

      if (!clip) {
        return res.status(404).json({ message: "Video clip not found" });
      }

      // Use transcoded version if available, otherwise fall back to original
      const videoUrl = clip.transcodedUrl || clip.url;

      // Send the browser straight to storage. Piping ride clips (~25 Mbps)
      // through this server can't keep up, so playback never starts.
      try {
        const signedUrl = await objectStorageService.getSignedReadUrl(videoUrl, VIDEO_URL_TTL_SECONDS);
        res.setHeader('Cache-Control', 'private, no-store');
        return res.redirect(302, signedUrl);
      } catch (error) {
        console.error("Could not sign video URL, streaming through the server:", error);
      }

      const file = await objectStorageService.getFileFromRawPath(videoUrl);
      const [metadata] = await file.getMetadata();

      // Handle range requests for seeking
      const range = req.headers.range;
      const fileSize = Number(metadata.size);

      if (range) {
        const parts = range.replace(/bytes=/, '').split('-');
        const start = parseInt(parts[0], 10);
        const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
        const chunkSize = end - start + 1;

        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': chunkSize,
          'Content-Type': 'video/mp4',
        });

        const stream = file.createReadStream({ start, end });
        stream.pipe(res);
      } else {
        res.writeHead(200, {
          'Content-Length': fileSize,
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
        });

        const stream = file.createReadStream();
        stream.pipe(res);
      }
    } catch (error) {
      console.error("Error streaming video:", error);
      if (!res.headersSent) {
        res.status(500).json({ message: "Failed to stream video" });
      }
    }
  });

  // Stream video thumbnail
  app.get("/api/video-clips/:id/thumbnail", async (req, res) => {
    try {
      const { id } = req.params;
      const clip = await storage.getVideoClipById(id);

      if (!clip || !clip.thumbnailUrl) {
        return res.status(404).json({ message: "Thumbnail not found" });
      }

      const file = await objectStorageService.getFileFromRawPath(clip.thumbnailUrl);
      await objectStorageService.downloadObject(file, res, 86400); // 24 hour cache
    } catch (error) {
      console.error("Error serving thumbnail:", error);
      if (!res.headersSent) {
        res.status(500).json({ message: "Failed to serve thumbnail" });
      }
    }
  });

  // Retry video processing (if it failed)
  app.post("/api/video-clips/:id/reprocess", requireAuth, async (req: any, res) => {
    try {
      if (!await getOwnedClip(req.params.id, req.dbUser.id)) {
        return res.status(404).json({ message: "Video clip not found" });
      }
      const result = await reprocessVideoClip(req.params.id);
      if (result === 'not_found') {
        return res.status(404).json({ message: "Video clip not found" });
      }
      if (result === 'already_active') {
        return res.status(400).json({ message: "Video is already being processed" });
      }
      res.json({ message: "Video processing started" });
    } catch (error) {
      console.error("Error reprocessing video:", error);
      res.status(500).json({ message: "Failed to start video processing" });
    }
  });

  // Initialize a chunked video upload and get a signed token
  app.post("/api/video/init-upload", requireAuth, async (req, res) => {
    try {
      const ip = req.ip || req.socket.remoteAddress || 'unknown';

      // Rate limiting
      if (!checkRateLimit(ip)) {
        return res.status(429).json({ message: "Too many requests, please slow down" });
      }

      // Check concurrent upload limit
      const currentUploads = uploadsPerIP.get(ip);
      if (currentUploads && currentUploads.size >= MAX_CONCURRENT_UPLOADS_PER_IP) {
        return res.status(429).json({ message: "Maximum concurrent uploads reached" });
      }

      // Generate upload key and token
      const uploadKey = `video-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
      const token = generateUploadToken(uploadKey, ip);

      // Track token
      validTokens.set(token, {
        uploadKey,
        expiresAt: Date.now() + UPLOAD_TOKEN_TTL_MS,
        ip
      });

      // Track upload per IP
      if (!uploadsPerIP.has(ip)) {
        uploadsPerIP.set(ip, new Set());
      }
      uploadsPerIP.get(ip)!.add(uploadKey);

      // Tracked from the start, so an upload abandoned before its first chunk
      // still gets cleaned up and gives its slot back.
      activeUploads.set(uploadKey, {
        lastActivity: Date.now(),
        totalChunks: 0,
        receivedChunks: new Set(),
        token,
        ip,
      });

      console.log(`Initialized upload ${uploadKey} for IP ${ip}`);

      res.json({ uploadKey, token });
    } catch (error) {
      console.error("Error initializing upload:", error);
      res.status(500).json({ message: "Failed to initialize upload" });
    }
  });

  // Chunked video upload - receive individual chunks
  const chunkUpload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: CHUNK_SIZE + 1024 * 1024, // Allow slightly larger than chunk size
      files: 1,
    },
  });

  app.post("/api/video/upload-chunk", requireAuth, chunkUpload.single('chunk'), async (req, res) => {
    try {
      const ip = req.ip || req.socket.remoteAddress || 'unknown';
      const { chunkIndex, totalChunks, uploadKey, token } = req.body;

      // Rate limiting
      if (!checkRateLimit(ip)) {
        return res.status(429).json({ message: "Too many requests" });
      }

      if (!req.file) {
        return res.status(400).json({ message: "No chunk data provided" });
      }

      if (!uploadKey || chunkIndex === undefined || !totalChunks || !token) {
        return res.status(400).json({ message: "Missing required parameters" });
      }

      // Verify token
      const tokenData = verifyUploadToken(token, ip);
      if (!tokenData || tokenData.uploadKey !== uploadKey) {
        return res.status(401).json({ message: "Invalid or expired upload token" });
      }

      // Validate upload key format (must be video-timestamp-randomhex)
      if (!/^video-\d+-[a-f0-9]+$/.test(uploadKey)) {
        return res.status(400).json({ message: "Invalid upload key format" });
      }

      const chunkIdx = parseInt(chunkIndex);
      const totalChunksNum = parseInt(totalChunks);

      // Validate chunk limits
      if (totalChunksNum > MAX_CHUNKS || chunkIdx >= totalChunksNum || chunkIdx < 0) {
        return res.status(400).json({ message: "Invalid chunk parameters" });
      }

      const uploadState = activeUploads.get(uploadKey);
      if (!uploadState) {
        return res.status(404).json({ message: "Upload expired, please start it again" });
      }
      uploadState.lastActivity = Date.now();
      if (uploadState.totalChunks === 0) {
        uploadState.totalChunks = totalChunksNum;
      }

      // Verify token matches the one used to initialize
      if (uploadState.token && uploadState.token !== token) {
        return res.status(401).json({ message: "Token mismatch" });
      }

      // Validate total chunks matches
      if (uploadState.totalChunks !== totalChunksNum) {
        return res.status(400).json({ message: "Total chunks mismatch" });
      }

      // Prevent duplicate chunk uploads
      if (uploadState.receivedChunks.has(chunkIdx)) {
        return res.json({ success: true, chunkIndex: chunkIdx, received: req.file.size, duplicate: true });
      }

      const chunkDir = path.join(CHUNK_UPLOAD_DIR, uploadKey);
      if (!fs.existsSync(chunkDir)) {
        fs.mkdirSync(chunkDir, { recursive: true });
      }

      const chunkPath = path.join(chunkDir, `chunk-${chunkIdx.toString().padStart(5, '0')}`);
      fs.writeFileSync(chunkPath, req.file.buffer);
      uploadState.receivedChunks.add(chunkIdx);

      console.log(`Received chunk ${chunkIdx + 1}/${totalChunksNum} for upload ${uploadKey} (${req.file.size} bytes)`);

      res.json({
        success: true,
        chunkIndex: chunkIdx,
        received: req.file.size,
        chunksReceived: uploadState.receivedChunks.size,
      });
    } catch (error) {
      console.error("Error handling chunk upload:", error);
      res.status(500).json({ message: "Failed to upload chunk" });
    }
  });

  // Chunked video upload - complete and assemble
  app.post("/api/video/complete-upload", requireAuth, async (req, res) => {
    try {
      const ip = req.ip || req.socket.remoteAddress || 'unknown';
      const { uploadKey, filename, contentType, token } = req.body;

      if (!uploadKey || !token) {
        return res.status(400).json({ message: "Upload key and token are required" });
      }

      // Verify token
      const tokenData = verifyUploadToken(token, ip);
      if (!tokenData || tokenData.uploadKey !== uploadKey) {
        return res.status(401).json({ message: "Invalid or expired upload token" });
      }

      // Validate upload key format
      if (!/^video-\d+-[a-f0-9]+$/.test(uploadKey)) {
        return res.status(400).json({ message: "Invalid upload key format" });
      }

      // Validate content type for video files
      const validVideoTypes = ['video/mp4', 'video/webm', 'video/quicktime', 'video/x-msvideo', 'video/avi'];
      const videoContentType = contentType || 'video/mp4';
      if (!validVideoTypes.includes(videoContentType)) {
        return res.status(400).json({ message: "Invalid content type for video" });
      }

      const uploadState = activeUploads.get(uploadKey);
      const chunkDir = path.join(CHUNK_UPLOAD_DIR, uploadKey);
      if (uploadState) {
        uploadState.lastActivity = Date.now();
      }

      if (!fs.existsSync(chunkDir)) {
        return res.status(404).json({ message: "Upload not found" });
      }

      const chunks = fs.readdirSync(chunkDir)
        .filter(f => f.startsWith('chunk-'))
        .sort();

      if (chunks.length === 0) {
        return res.status(400).json({ message: "No chunks found" });
      }

      // Validate all chunks are present
      if (uploadState && (uploadState.totalChunks === 0 || chunks.length !== uploadState.totalChunks)) {
        return res.status(400).json({
          message: `Missing chunks: expected ${uploadState.totalChunks}, got ${chunks.length}`
        });
      }

      console.log(`Assembling ${chunks.length} chunks for upload ${uploadKey}`);

      const uploadURL = await objectStorageService.getObjectEntityUploadURL();

      // Stream the chunks to object storage one after another. Joining them
      // into one file first doubled the disk use, and writing them without
      // waiting on the stream held the whole video in memory, which a 4K
      // clip of a gigabyte or more could run the server out of.
      const chunkPaths = chunks.map((chunkFile) => path.join(chunkDir, chunkFile));
      const totalSize = chunkPaths.reduce((sum, chunkPath) => sum + fs.statSync(chunkPath).size, 0);
      console.log(`Uploading ${totalSize} bytes from ${chunks.length} chunks`);

      const { Readable } = await import('stream');
      const readChunks = async function* () {
        for (const chunkPath of chunkPaths) {
          yield* fs.createReadStream(chunkPath);
        }
      };

      const uploadResponse = await fetch(uploadURL, {
        method: 'PUT',
        body: Readable.toWeb(Readable.from(readChunks())) as ReadableStream,
        headers: {
          'Content-Type': videoContentType,
          'Content-Length': String(totalSize),
        },
        // @ts-ignore - duplex is required for streaming body
        duplex: 'half',
      });

      if (!uploadResponse.ok) {
        throw new Error(`Failed to upload to object storage: ${uploadResponse.status}`);
      }

      // Clean up
      fs.rmSync(chunkDir, { recursive: true, force: true });

      // Clean up IP tracking and token (uploadState was already retrieved above)
      if (uploadState) {
        const ipUploads = uploadsPerIP.get(uploadState.ip);
        if (ipUploads) {
          ipUploads.delete(uploadKey);
          if (ipUploads.size === 0) {
            uploadsPerIP.delete(uploadState.ip);
          }
        }
        // Invalidate the token
        validTokens.delete(token);
      }

      activeUploads.delete(uploadKey);

      const url = new URL(uploadURL);
      const normalizedUrl = objectStorageService.normalizeObjectEntityPath(url.pathname);

      console.log(`Video upload complete: ${normalizedUrl}`);

      res.json({
        success: true,
        url: normalizedUrl,
        size: totalSize
      });
    } catch (error) {
      console.error("Error completing video upload:", error);
      res.status(500).json({ message: "Failed to complete upload" });
    }
  });

  // Chunked video upload - abort/cleanup
  app.delete("/api/video/upload/:uploadKey", async (req, res) => {
    try {
      const { uploadKey } = req.params;

      // Validate upload key format
      if (!/^video-\d+-[a-f0-9]+$/.test(uploadKey)) {
        return res.status(400).json({ message: "Invalid upload key format" });
      }

      const chunkDir = path.join(CHUNK_UPLOAD_DIR, uploadKey);
      const uploadState = activeUploads.get(uploadKey);

      if (fs.existsSync(chunkDir)) {
        fs.rmSync(chunkDir, { recursive: true, force: true });
      }

      // Clean up IP tracking and invalidate token
      if (uploadState) {
        const ipUploads = uploadsPerIP.get(uploadState.ip);
        if (ipUploads) {
          ipUploads.delete(uploadKey);
          if (ipUploads.size === 0) {
            uploadsPerIP.delete(uploadState.ip);
          }
        }
        // Invalidate the token
        validTokens.delete(uploadState.token);
      }

      activeUploads.delete(uploadKey);

      res.json({ success: true });
    } catch (error) {
      console.error("Error aborting upload:", error);
      res.status(500).json({ message: "Failed to abort upload" });
    }
  });

  // Get upload status for resume capability
  app.post("/api/video/upload/:uploadKey/status", async (req, res) => {
    try {
      const ip = req.ip || req.socket.remoteAddress || 'unknown';
      const { uploadKey } = req.params;
      const { token } = req.body;

      // Validate upload key format
      if (!/^video-\d+-[a-f0-9]+$/.test(uploadKey)) {
        return res.status(400).json({ message: "Invalid upload key format" });
      }

      // Verify token
      if (!token) {
        return res.status(401).json({ message: "Token required" });
      }
      const tokenData = verifyUploadToken(token, ip);
      if (!tokenData || tokenData.uploadKey !== uploadKey) {
        return res.status(401).json({ message: "Invalid or expired upload token" });
      }

      const uploadState = activeUploads.get(uploadKey);
      if (!uploadState) {
        return res.status(404).json({ message: "Upload not found" });
      }

      res.json({
        totalChunks: uploadState.totalChunks,
        receivedChunks: Array.from(uploadState.receivedChunks),
        chunksReceived: uploadState.receivedChunks.size,
      });
    } catch (error) {
      console.error("Error getting upload status:", error);
      res.status(500).json({ message: "Failed to get upload status" });
    }
  });

  // ── GPX Inbox & Webhook ──────────────────────────────────────────────────

  // Get or create the user's webhook token
  app.get("/api/inbox/token", requireAuth, async (req: any, res) => {
    try {
      const userId = req.dbUser.id;
      let tokenRow = await storage.getWebhookTokenByUserId(userId);
      if (!tokenRow) {
        const token = crypto.randomBytes(24).toString('hex');
        tokenRow = await storage.upsertWebhookToken(userId, token);
      }
      res.json({ token: tokenRow.token });
    } catch (error) {
      console.error("Error getting webhook token:", error);
      res.status(500).json({ message: "Failed to get webhook token" });
    }
  });

  // Regenerate the user's webhook token
  app.post("/api/inbox/token/regenerate", requireAuth, async (req: any, res) => {
    try {
      const userId = req.dbUser.id;
      const token = crypto.randomBytes(24).toString('hex');
      const tokenRow = await storage.upsertWebhookToken(userId, token);
      res.json({ token: tokenRow.token });
    } catch (error) {
      console.error("Error regenerating webhook token:", error);
      res.status(500).json({ message: "Failed to regenerate webhook token" });
    }
  });

  // Get all inbox items for the authenticated user
  app.get("/api/inbox", requireAuth, async (req: any, res) => {
    try {
      const items = await storage.getInboxItems(req.dbUser.id);
      res.json(items);
    } catch (error) {
      console.error("Error fetching inbox:", error);
      res.status(500).json({ message: "Failed to fetch inbox" });
    }
  });

  // Delete an inbox item
  app.delete("/api/inbox/:id", requireAuth, async (req: any, res) => {
    try {
      const item = await storage.getInboxItemById(req.params.id);
      if (!item || item.userId !== req.dbUser.id) {
        return res.status(404).json({ message: "Item not found" });
      }
      await storage.deleteInboxItem(req.params.id);
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting inbox item:", error);
      res.status(500).json({ message: "Failed to delete inbox item" });
    }
  });

  // Promote an inbox item to a field note
  app.post("/api/inbox/:id/promote", requireAuth, async (req: any, res) => {
    try {
      const item = await storage.getInboxItemById(req.params.id);
      if (!item || item.userId !== req.dbUser.id) {
        return res.status(404).json({ message: "Item not found" });
      }
      // Photos picked in the same dialog come along, as on POST /api/field-notes.
      const photosData = req.body.photos;
      const photoError = validateTripPhotos(photosData);
      if (photoError) return res.status(400).json({ message: photoError });
      const stats = item.gpxStats as any;
      // Keep the GPX's times so the trip can take video clips.
      const { timedTrack, startTime, endTime } = timedTripFields(item.rawGpx);
      const fieldNote = await storage.createFieldNote({
        userId: req.dbUser.id,
        title: req.body.title || item.filename.replace(/\.gpx$/i, ''),
        description: req.body.description || '',
        tripType: Array.isArray(req.body.tripType) ? req.body.tripType : (req.body.tripType ? [req.body.tripType] : ['hiking']),
        date: stats?.date ? new Date(stats.date) : new Date(item.receivedAt),
        distance: stats?.distance ?? null,
        elevationGain: stats?.elevationGain ?? null,
        gpxData: inboxTripGpxData(stats, timedTrack),
        startTime,
        endTime,
        stravaId: item.stravaId ?? null,
        stravaSource: item.source ?? null,
      });
      if (Array.isArray(photosData) && photosData.length > 0) {
        await storage.updateFieldNotePhotos(fieldNote.id, photosData);
      }
      await storage.updateInboxItemStatus(item.id, 'promoted');
      res.json({ fieldNote });
    } catch (error) {
      console.error("Error promoting inbox item:", error);
      res.status(500).json({ message: "Failed to promote inbox item" });
    }
  });

  // PUBLIC webhook endpoint — accepts GPX via multipart or raw body
  const gpxWebhookMulter = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

  app.post("/api/webhook/gpx/:token", gpxWebhookMulter.single('file'), async (req, res) => {
    try {
      const { token } = req.params;
      const tokenRow = await storage.getWebhookTokenByToken(token);
      if (!tokenRow) {
        return res.status(401).json({ message: "Invalid webhook token" });
      }

      let rawGpx: string;
      let filename: string;

      if (req.file) {
        // multipart upload
        rawGpx = req.file.buffer.toString('utf-8');
        filename = req.file.originalname || 'track.gpx';
      } else if (req.body && typeof req.body === 'string' && req.body.length > 0) {
        rawGpx = req.body;
        filename = (req.headers['x-filename'] as string) || 'track.gpx';
      } else if (req.body && req.body.gpx) {
        rawGpx = req.body.gpx;
        filename = req.body.filename || 'track.gpx';
      } else {
        return res.status(400).json({ message: "No GPX data found. Send as multipart file field 'file', raw body, or JSON {gpx, filename}" });
      }

      if (!rawGpx.includes('<gpx') && !rawGpx.includes('<trk')) {
        return res.status(400).json({ message: "Content does not appear to be valid GPX" });
      }

      // Parse basic stats from the GPX
      let gpxStats: any = null;
      try {
        const { parseGpxData } = await import('@shared/gpx-utils');
        gpxStats = parseGpxData(rawGpx);
      } catch (_) { /* stats are optional */ }

      const sourceIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket.remoteAddress || '';
      const item = await storage.createInboxItem({
        userId: tokenRow.userId,
        filename,
        rawGpx,
        gpxStats,
        sourceIp,
      });

      res.status(201).json({ id: item.id, filename: item.filename, receivedAt: item.receivedAt });
    } catch (error) {
      console.error("Webhook GPX error:", error);
      res.status(500).json({ message: "Failed to process GPX" });
    }
  });

  // ── Strava OAuth & Import ─────────────────────────────────────────────────

  function stravaAuthorizeUrl(req: any, mobile: boolean): string {
    const stateNonce = crypto.randomBytes(24).toString("hex");
    stravaOAuthStates.set(stateNonce, {
      userId: req.dbUser.id,
      createdAt: Date.now(),
      mobile,
    });

    const redirectUri = `https://${req.hostname}/api/strava/callback`;
    const params = new URLSearchParams({
      client_id: process.env.STRAVA_CLIENT_ID!,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "read,activity:read_all",
      approval_prompt: "auto",
      state: stateNonce,
    });
    return `https://www.strava.com/oauth/authorize?${params}`;
  }

  // Step 1: Redirect user to Strava consent page using app-level credentials
  app.get("/api/strava/auth", requireAuth, async (req: any, res) => {
    if (!process.env.STRAVA_CLIENT_ID) {
      return res.redirect("/inbox?strava=error");
    }
    res.redirect(stravaAuthorizeUrl(req, false));
  });

  // Step 1 for the iOS app: it authenticates with a bearer token, so it asks
  // for the consent URL and opens it in its own browser sheet.
  app.get("/api/strava/auth-url", requireAuth, async (req: any, res) => {
    if (!process.env.STRAVA_CLIENT_ID) {
      return res.status(503).json({ message: "Strava isn't configured on the server" });
    }
    res.json({ url: stravaAuthorizeUrl(req, true) });
  });

  // Step 2: Handle OAuth callback using app-level credentials. Web states need
  // the Clerk session; mobile states carry the user in the nonce.
  app.get("/api/strava/callback", (req: any, res, next) => {
    const pending = stravaOAuthStates.get(String(req.query.state ?? ""));
    if (pending?.mobile) {
      req.dbUser = { id: pending.userId };
      return next();
    }
    return requireAuth(req, res, next);
  }, async (req: any, res) => {
    const { code, error, scope, state } = req.query as Record<string, string>;
    const isMobile = !!(state && stravaOAuthStates.get(state)?.mobile);
    const finish = (status: string) => res.redirect(
      isMobile ? `bigmiles://strava?status=${status}` : `/inbox?strava=${status}`,
    );

    if (error || !code) {
      if (state) stravaOAuthStates.delete(state);
      return finish("denied");
    }

    const expectedState = state ? stravaOAuthStates.get(state) : undefined;
    if (state) stravaOAuthStates.delete(state);
    if (
      !expectedState ||
      expectedState.userId !== req.dbUser.id ||
      Date.now() - expectedState.createdAt > 10 * 60 * 1000
    ) {
      console.warn("Strava OAuth state mismatch");
      return finish("error");
    }

    const clientId = process.env.STRAVA_CLIENT_ID;
    const clientSecret = process.env.STRAVA_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      return finish("error");
    }

    try {
      const userId = req.dbUser.id;
      const redirectUri = `https://${req.hostname}/api/strava/callback`;
      const tokenResp = await fetch("https://www.strava.com/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: clientId,
          client_secret: clientSecret,
          code,
          grant_type: "authorization_code",
          redirect_uri: redirectUri,
        }),
      });

      if (!tokenResp.ok) {
        console.error("Strava token exchange failed:", await tokenResp.text());
        return finish("error");
      }

      const tokenData = await tokenResp.json() as {
        access_token: string;
        refresh_token: string;
        expires_at: number;
        athlete: { id: number };
      };

      await storage.upsertStravaConnection({
        userId,
        stravaAthleteId: tokenData.athlete.id,
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token,
        expiresAt: tokenData.expires_at,
        scope: scope ?? null,
      });

      finish("connected");
    } catch (err) {
      console.error("Strava callback error:", err);
      finish("error");
    }
  });

  // Connection status
  app.get("/api/strava/status", requireAuth, async (req: any, res) => {
    try {
      const appConfigured = !!(process.env.STRAVA_CLIENT_ID && process.env.STRAVA_CLIENT_SECRET);
      const conn = await storage.getStravaConnection(req.dbUser.id);
      if (!appConfigured) {
        return res.json({ state: "not_configured", connected: false });
      }
      if (!conn?.accessToken || !conn.stravaAthleteId) {
        return res.json({ state: "disconnected", connected: false });
      }
      res.json({
        state: "connected",
        connected: true,
        stravaAthleteId: conn.stravaAthleteId,
        connectedAt: conn.connectedAt,
      });
    } catch (err) {
      console.error("Strava status error:", err);
      res.status(500).json({ message: "Failed to get Strava status" });
    }
  });

  // Disconnect
  app.delete("/api/strava/disconnect", requireAuth, async (req: any, res) => {
    try {
      await storage.deleteStravaConnection(req.dbUser.id);
      res.json({ success: true });
    } catch (err) {
      console.error("Strava disconnect error:", err);
      res.status(500).json({ message: "Failed to disconnect Strava" });
    }
  });

  // List recent activities from Strava (proxied, not stored)
  app.get("/api/strava/activities", requireAuth, async (req: any, res) => {
    try {
      const userId = req.dbUser.id;
      const perPage = 30;
      const resp = await stravaFetch(userId, `/athlete/activities?per_page=${perPage}`);
      if (!resp.ok) {
        const body = await resp.text();
        console.error("Strava activities fetch failed:", body);
        return res.status(resp.status).json({ message: "Failed to fetch Strava activities" });
      }
      const activities = await resp.json();
      res.json(activities);
    } catch (err: any) {
      if (err.message?.includes("not connected")) return res.status(401).json({ message: "Strava not connected" });
      console.error("Strava activities error:", err);
      res.status(500).json({ message: "Failed to fetch activities" });
    }
  });

  // List routes from Strava (proxied, not stored)
  app.get("/api/strava/routes", requireAuth, async (req: any, res) => {
    try {
      const userId = req.dbUser.id;
      const conn = await storage.getStravaConnection(userId);
      if (!conn) return res.status(401).json({ message: "Strava not connected" });

      const resp = await stravaFetch(userId, `/athlete/routes?per_page=30`);
      if (!resp.ok) {
        const body = await resp.text();
        console.error("Strava routes fetch failed:", body);
        return res.status(resp.status).json({ message: "Failed to fetch Strava routes" });
      }
      const routes = await resp.json();
      res.json(routes);
    } catch (err: any) {
      if (err.message?.includes("not connected")) return res.status(401).json({ message: "Strava not connected" });
      console.error("Strava routes error:", err);
      res.status(500).json({ message: "Failed to fetch routes" });
    }
  });

  // Import a Strava activity into the inbox
  app.post("/api/strava/import/activity/:stravaId", requireAuth, async (req: any, res) => {
    try {
      const userId = req.dbUser.id;
      const { stravaId } = req.params;

      // Dedup check (scoped to source so activity/route IDs don't collide)
      const existing = await storage.getInboxItemByStravaId(userId, "strava-activity", stravaId);
      if (existing) {
        return res.status(409).json({ message: "Already in your inbox", inboxItemId: existing.id });
      }

      // Fetch activity metadata
      const activityResp = await stravaFetch(userId, `/activities/${stravaId}`);
      if (!activityResp.ok) {
        return res.status(activityResp.status).json({ message: "Activity not found on Strava" });
      }
      const activity = await activityResp.json() as {
        id: number; name: string; start_date: string; sport_type: string;
      };

      // Fetch GPS streams
      const streamsResp = await stravaFetch(
        userId,
        `/activities/${stravaId}/streams?keys=latlng,altitude,time&key_by_type=true`
      );
      if (!streamsResp.ok) {
        return res.status(streamsResp.status).json({ message: "Failed to fetch activity streams" });
      }
      const streams = await streamsResp.json();

      if (!streams.latlng?.data?.length) {
        return res.status(422).json({ message: "Activity has no GPS data" });
      }

      const rawGpx = buildGpxFromActivity(activity, streams);
      const safeName = activity.name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 50);
      const filename = `strava_activity_${safeName}_${stravaId}.gpx`;

      const inboxItem = await importGpxToInbox({ userId, rawGpx, filename, source: "strava-activity", stravaId });
      res.status(201).json(inboxItem);
    } catch (err: any) {
      if (err.message?.includes("not connected")) return res.status(401).json({ message: "Strava not connected" });
      console.error("Strava activity import error:", err);
      res.status(500).json({ message: "Failed to import activity" });
    }
  });

  // Import a Strava route into the inbox
  app.post("/api/strava/import/route/:stravaId", requireAuth, async (req: any, res) => {
    try {
      const userId = req.dbUser.id;
      const { stravaId } = req.params;

      // Dedup check (scoped to source so activity/route IDs don't collide)
      const existing = await storage.getInboxItemByStravaId(userId, "strava-route", stravaId);
      if (existing) {
        return res.status(409).json({ message: "Already in your inbox", inboxItemId: existing.id });
      }

      // Fetch route metadata for the filename
      const routeMetaResp = await stravaFetch(userId, `/routes/${stravaId}`);
      if (!routeMetaResp.ok) {
        return res.status(routeMetaResp.status).json({ message: "Route not found on Strava" });
      }
      const routeMeta = await routeMetaResp.json() as { id: number; name: string };

      // Fetch the GPX export directly from Strava
      const gpxResp = await stravaFetch(userId, `/routes/${stravaId}/export_gpx`);
      if (!gpxResp.ok) {
        return res.status(gpxResp.status).json({ message: "Failed to export route GPX from Strava" });
      }
      const rawGpx = await gpxResp.text();

      const safeName = routeMeta.name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 50);
      const filename = `strava_route_${safeName}_${stravaId}.gpx`;

      const inboxItem = await importGpxToInbox({ userId, rawGpx, filename, source: "strava-route", stravaId });
      res.status(201).json(inboxItem);
    } catch (err: any) {
      if (err.message?.includes("not connected")) return res.status(401).json({ message: "Strava not connected" });
      console.error("Strava route import error:", err);
      res.status(500).json({ message: "Failed to import route" });
    }
  });

  // Associate a Strava activity/route with a manually created trip
  // (creates a lightweight inbox entry so promote still works, but no GPX download)
  app.post("/api/strava/associate/:type/:stravaId", requireAuth, async (req: any, res) => {
    try {
      const userId = req.dbUser.id;
      const type = req.params.type;
      if (type !== "activity" && type !== "route") {
        return res.status(400).json({ message: "Invalid type. Must be 'activity' or 'route'." });
      }
      const { stravaId } = req.params;
      const source = type === "activity" ? "strava-activity" : "strava-route";

      // Dedup check
      const existing = await storage.getInboxItemByStravaId(userId, source, stravaId);
      if (existing) {
        return res.status(409).json({ message: "Already in your inbox", inboxItemId: existing.id });
      }

      // Fetch metadata for the filename
      let name = "Strava";
      if (type === "activity") {
        const resp = await stravaFetch(userId, `/activities/${stravaId}`);
        if (resp.ok) {
          const data = await resp.json() as { name: string; sport_type: string; start_date: string };
          name = data.name;
        }
      } else {
        const resp = await stravaFetch(userId, `/routes/${stravaId}`);
        if (resp.ok) {
          const data = await resp.json() as { name: string };
          name = data.name;
        }
      }

      const safeName = name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 50);
      const filename = `strava_${type}_${safeName}_${stravaId}.gpx`;

      // Create an inbox entry with no GPX data (status stays pending so user can promote)
      const inboxItem = await storage.createInboxItem({
        userId,
        filename,
        rawGpx: "", // empty GPX — user will manage the trip manually
        source,
        stravaId,
      });
      res.status(201).json(inboxItem);
    } catch (err: any) {
      if (err.message?.includes("not connected")) return res.status(401).json({ message: "Strava not connected" });
      console.error("Strava associate error:", err);
      res.status(500).json({ message: "Failed to associate" });
    }
  });

  // ── Publishing ────────────────────────────────────────────────────────────

  function slugify(title: string): string {
    return title
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .slice(0, 60);
  }

  async function uniqueSlug(base: string, check: (s: string) => Promise<boolean>): Promise<string> {
    let slug = base || "untitled";
    if (await check(slug)) return slug;
    for (let i = 2; i <= 99; i++) {
      const candidate = `${slug}-${i}`;
      if (await check(candidate)) return candidate;
    }
    return `${slug}-${Date.now()}`;
  }

  // Publish a field note
  app.post("/api/field-notes/:id/publish", requireAuth, async (req: any, res) => {
    try {
      const note = await getOwnedFieldNote(req.params.id, req.dbUser.id);
      if (!note) return res.status(404).json({ message: "Field note not found" });

      // A shared trip is view-only for anyone with the link, so give it a
      // random suffix that can't be guessed from the title.
      const slug = note.slug ?? `${slugify(note.title) || "trip"}-${crypto.randomBytes(6).toString("base64url").replace(/[-_]/g, "").slice(0, 8).toLowerCase()}`;
      const updated = await storage.publishFieldNote(note.id, slug);
      res.json(updated);
    } catch (err) {
      console.error("Publish field note error:", err);
      res.status(500).json({ message: "Failed to publish" });
    }
  });

  app.post("/api/field-notes/:id/unpublish", requireAuth, async (req: any, res) => {
    try {
      if (!await getOwnedFieldNote(req.params.id, req.dbUser.id)) {
        return res.status(404).json({ message: "Field note not found" });
      }
      const updated = await storage.unpublishFieldNote(req.params.id);
      if (!updated) return res.status(404).json({ message: "Field note not found" });
      res.json(updated);
    } catch (err) {
      console.error("Unpublish field note error:", err);
      res.status(500).json({ message: "Failed to unpublish" });
    }
  });

  // ── Expeditions ───────────────────────────────────────────────────────────

  app.get("/api/expeditions", requireAuth, async (req, res) => {
    try {
      const userId = (req as any).dbUser.id;
      const exps = await storage.getExpeditionsByUser(userId);
      res.json(exps);
    } catch (err) {
      res.status(500).json({ message: "Failed to fetch expeditions" });
    }
  });

  app.get("/api/expeditions/:id", requireAuth, async (req: any, res) => {
    try {
      const exp = await getOwnedExpedition(req.params.id, req.dbUser.id);
      if (!exp) return res.status(404).json({ message: "Expedition not found" });
      const fieldNotes = await storage.getExpeditionFieldNotes(exp.id);
      res.json({ ...exp, fieldNotes });
    } catch (err) {
      res.status(500).json({ message: "Failed to fetch expedition" });
    }
  });

  app.post("/api/expeditions", requireAuth, async (req: any, res) => {
    try {
      const userId = (req as any).dbUser.id;
      const { fieldNoteIds, ...body } = req.body;
      const parsed = insertExpeditionSchema.safeParse({ ...body, userId });
      if (!parsed.success) return res.status(400).json({ message: "Invalid data", errors: parsed.error.errors });
      if (Array.isArray(fieldNoteIds) && !await ownsEveryFieldNote(userId, fieldNoteIds)) {
        return res.status(400).json({ message: "One or more field notes are unavailable" });
      }
      const exp = await storage.createExpedition(parsed.data);
      if (Array.isArray(fieldNoteIds) && fieldNoteIds.length > 0) {
        await storage.setExpeditionFieldNotes(exp.id, fieldNoteIds);
      }
      res.status(201).json(exp);
    } catch (err) {
      console.error("Create expedition error:", err);
      res.status(500).json({ message: "Failed to create expedition" });
    }
  });

  app.put("/api/expeditions/:id", requireAuth, async (req: any, res) => {
    try {
      const userId = req.dbUser.id;
      const existing = await getOwnedExpedition(req.params.id, userId);
      if (!existing) return res.status(404).json({ message: "Expedition not found" });
      const { fieldNoteIds, userId: _ignoredUserId, ...body } = req.body;
      if (Array.isArray(fieldNoteIds) && !await ownsEveryFieldNote(userId, fieldNoteIds)) {
        return res.status(400).json({ message: "One or more field notes are unavailable" });
      }
      const exp = await storage.updateExpedition(req.params.id, body);
      if (!exp) return res.status(404).json({ message: "Expedition not found" });
      if (Array.isArray(fieldNoteIds)) {
        await storage.setExpeditionFieldNotes(exp.id, fieldNoteIds);
      }
      res.json(exp);
    } catch (err) {
      res.status(500).json({ message: "Failed to update expedition" });
    }
  });

  app.delete("/api/expeditions/:id", requireAuth, async (req: any, res) => {
    try {
      if (!await getOwnedExpedition(req.params.id, req.dbUser.id)) {
        return res.status(404).json({ message: "Expedition not found" });
      }
      const deleted = await storage.deleteExpedition(req.params.id);
      if (!deleted) return res.status(404).json({ message: "Expedition not found" });
      res.status(204).send();
    } catch (err) {
      res.status(500).json({ message: "Failed to delete expedition" });
    }
  });

  app.post("/api/expeditions/:id/publish", requireAuth, async (req: any, res) => {
    try {
      const exp = await getOwnedExpedition(req.params.id, req.dbUser.id);
      if (!exp) return res.status(404).json({ message: "Expedition not found" });
      const baseSlug = slugify(exp.title);
      const slug = exp.slug ?? await uniqueSlug(baseSlug, async (s) => !await storage.getPublishedExpeditionBySlug(s));
      const updated = await storage.publishExpedition(exp.id, slug);
      res.json(updated);
    } catch (err) {
      res.status(500).json({ message: "Failed to publish expedition" });
    }
  });

  app.post("/api/expeditions/:id/unpublish", requireAuth, async (req: any, res) => {
    try {
      if (!await getOwnedExpedition(req.params.id, req.dbUser.id)) {
        return res.status(404).json({ message: "Expedition not found" });
      }
      const updated = await storage.unpublishExpedition(req.params.id);
      if (!updated) return res.status(404).json({ message: "Expedition not found" });
      res.json(updated);
    } catch (err) {
      res.status(500).json({ message: "Failed to unpublish expedition" });
    }
  });

  // ── Public endpoints (no auth) ────────────────────────────────────────────

  app.get("/api/public/field-notes/:slug", async (req, res) => {
    try {
      const note = await storage.getPublishedFieldNoteBySlug(req.params.slug);
      if (!note) return res.status(404).json({ message: "Not found" });
      const [photos, clips] = await Promise.all([
        storage.getPhotosByFieldNoteId(note.id),
        storage.getVideoClipsByTripId(note.id),
      ]);
      // Only playable clips, with what the trip view needs to place them on
      // the route; the player streams them through /api/video-clips/:id/stream.
      const videoClips = clips
        .filter((c) => c.processingStatus === "ready")
        .map(({
          id, fieldNoteId, title, url, transcodedUrl, thumbnailUrl, processingStatus,
          startTime, endTime, duration, startLatitude, startLongitude, endLatitude, endLongitude, color,
        }) => ({
          id, fieldNoteId, title, url: transcodedUrl || url, thumbnailUrl, processingStatus,
          startTime, endTime, duration, startLatitude, startLongitude, endLatitude, endLongitude, color,
        }));
      res.json({ ...note, photos, videoClips });
    } catch (err) {
      res.status(500).json({ message: "Failed to fetch field note" });
    }
  });

  app.get("/api/public/expeditions/:slug", async (req, res) => {
    try {
      const exp = await storage.getPublishedExpeditionBySlug(req.params.slug);
      if (!exp) return res.status(404).json({ message: "Not found" });
      const rows = await storage.getExpeditionFieldNotes(exp.id);
      const fieldNotes = await Promise.all(
        rows.filter(({ fieldNote }) => fieldNote.userId === exp.userId).map(async ({ fieldNote, position }) => {
          const photos = await storage.getPhotosByFieldNoteId(fieldNote.id);
          return { ...fieldNote, photos, position };
        })
      );
      res.json({ ...exp, fieldNotes });
    } catch (err) {
      res.status(500).json({ message: "Failed to fetch expedition" });
    }
  });

  const httpServer = createServer(app);
  return httpServer;
}
