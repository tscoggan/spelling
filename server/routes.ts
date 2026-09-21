import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { insertGameSessionSchema, insertWordSchema, insertCustomWordListSchema, insertFlaggedWordSchema, type CustomWordList, type User } from "@shared/schema";
import { z } from "zod";
import { setupAuth, hashPassword, comparePasswords } from "./auth";
import { IllustrationJobService } from "./services/illustrationJobService";
import { ObjectStorageService, ObjectNotFoundError } from "./objectStorage";
import { sendPasswordResetEmail, sendEmailUpdateNotification, sendContactEmail, sendAccountDeletionEmail } from "./services/emailService";
import multer from "multer";
import crypto from "crypto";
import { APP_VERSION } from "@shared/version";
import { DEFAULT_ADMIN } from "./config/admin";
import { AGREEMENT_VERSIONS, hashAgreementText, SCHOOL_CERTIFICATION_VERSION } from "@shared/agreements";
import { encrypt } from "./services/encryption";
import { db } from "./db";
import { sql } from "drizzle-orm";
import { AppleReceiptUnavailableError, fetchAppleReceipt } from "./services/appleReceiptTransport";

// ---------------------------------------------------------------------------
// Metadata refresh job — DB-backed (persists across page navigations and
// server restarts). One row per job; status endpoint reads the latest row.
//
// Rate: BATCH_SIZE=5 words per batch, BATCH_DELAY_MS=20 000 ms between batches
// → 5 words / 20 s = 15 words/min = 900 words/hour  (safe under 1 000/hr limit)
// ---------------------------------------------------------------------------
interface MetadataRefreshJobRow {
  id: number;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  total: number;
  processed: number;
  valid: number;
  invalid: number;
  skipped: number;
  maxWordId: number | null;
  skipIfUpdatedAfter: string | null;
  lastProcessedWordId: number | null;
  notFoundWordsJson: string | null;
  error: string | null;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}

async function getLatestRefreshJob(): Promise<MetadataRefreshJobRow | null> {
  const rows = await db.execute(sql`
    SELECT id, status, total, processed, valid, invalid, skipped,
           max_word_id AS "maxWordId",
           skip_if_updated_after AS "skipIfUpdatedAfter",
           last_processed_word_id AS "lastProcessedWordId",
           not_found_words_json AS "notFoundWordsJson",
           error,
           started_at AS "startedAt", completed_at AS "completedAt", updated_at AS "updatedAt"
    FROM metadata_refresh_jobs
    ORDER BY id DESC
    LIMIT 1
  `);
  if (rows.rows.length === 0) return null;
  return rows.rows[0] as MetadataRefreshJobRow;
}

async function updateRefreshJob(id: number, fields: {
  status?: string;
  processed?: number;
  valid?: number;
  invalid?: number;
  skipped?: number;
  lastProcessedWordId?: number | null;
  notFoundWordsJson?: string | null;
  error?: string | null;
  completedAt?: string | null;
}) {
  // Build update using individual queries per field group to stay safe with drizzle sql template
  await db.execute(sql`
    UPDATE metadata_refresh_jobs SET
      status                 = COALESCE(${fields.status ?? null}, status),
      processed              = COALESCE(${fields.processed ?? null}, processed),
      valid                  = COALESCE(${fields.valid ?? null}, valid),
      invalid                = COALESCE(${fields.invalid ?? null}, invalid),
      skipped                = COALESCE(${fields.skipped ?? null}, skipped),
      last_processed_word_id = COALESCE(${fields.lastProcessedWordId ?? null}, last_processed_word_id),
      not_found_words_json   = ${fields.notFoundWordsJson !== undefined ? fields.notFoundWordsJson : sql`not_found_words_json`},
      error                  = ${fields.error !== undefined ? fields.error : sql`error`},
      completed_at           = ${fields.completedAt !== undefined ? fields.completedAt : sql`completed_at`},
      updated_at             = NOW()
    WHERE id = ${id}
  `);
}

function getClientIp(req: any): string {
  const forwarded = req.headers["x-forwarded-for"];
  const ip = typeof forwarded === "string" ? forwarded.split(",")[0].trim() : req.ip ?? req.socket?.remoteAddress ?? "unknown";
  return ip;
}

async function ensureDefaultAdmin() {
  const existingAdmin = await storage.getUserByUsername(DEFAULT_ADMIN.username);
  if (!existingAdmin) {
    const hashedPassword = await hashPassword(DEFAULT_ADMIN.password);
    await storage.createUser({
      username: DEFAULT_ADMIN.username,
      password: hashedPassword,
      firstName: DEFAULT_ADMIN.firstName,
      lastName: DEFAULT_ADMIN.lastName,
      email: null,
      role: "admin",
      accountType: "admin",
      stars: 0,
    });
    console.log("Default admin account created");
  }
}

export async function registerRoutes(app: Express): Promise<Server> {
  setupAuth(app);
  
  await ensureDefaultAdmin();

  const requirePaidAccount = async (req: any, res: any, next: any) => {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Authentication required" });
    }
    if (user.accountType === 'free') {
      return res.status(403).json({ error: "This feature requires a paid account. Please upgrade to access social features." });
    }
    // Family accounts must have a verified (paid) subscription
    if (user.accountType === 'family_parent' || user.accountType === 'family_child') {
      try {
        const member = await storage.getFamilyMemberByUserId(user.id);
        if (member) {
          const family = await storage.getFamilyAccount(member.familyId);
          if (!family || family.vpcStatus !== 'verified') {
            return res.status(403).json({
              error: "Your family subscription is not active. Please complete payment to access this feature.",
              code: "PAYMENT_REQUIRED",
            });
          }
        }
      } catch (err) {
        console.error("requirePaidAccount: error checking family vpcStatus", err);
        return res.status(500).json({ error: "Unable to verify subscription status" });
      }
    }
    next();
  };

  // Middleware that blocks only family accounts whose subscription is unpaid/unverified.
  // Free and other account types are allowed through so they can still play games.
  const requireFamilySubscription = async (req: any, res: any, next: any) => {
    const user = req.user;
    if (!user) return res.status(401).json({ error: "Authentication required" });
    if (user.accountType === 'family_parent' || user.accountType === 'family_child') {
      try {
        const member = await storage.getFamilyMemberByUserId(user.id);
        if (member) {
          const family = await storage.getFamilyAccount(member.familyId);
          if (!family || family.vpcStatus !== 'verified') {
            return res.status(403).json({
              error: "Your family subscription is not active. Please complete payment to access this feature.",
              code: "PAYMENT_REQUIRED",
            });
          }
        }
      } catch (err) {
        console.error("requireFamilySubscription: error checking vpcStatus", err);
        return res.status(500).json({ error: "Unable to verify subscription status" });
      }
    }
    next();
  };

  // Returns whether a user currently has an active (paid, unexpired) family
  // subscription. Used to prevent accidental double-payment across Apple IAP and
  // Stripe — e.g. creating a second account, or subscribing again while already
  // covered. A "verified" family account counts as active unless its
  // subscriptionExpiresAt is in the past.
  const getUserActiveSubscription = async (
    userId: number,
  ): Promise<{ active: boolean; method: string | null; expiresAt: Date | null }> => {
    try {
      const family = await storage.getFamilyAccountByParentId(userId);
      if (family && family.vpcStatus === "verified") {
        const exp = family.subscriptionExpiresAt ? new Date(family.subscriptionExpiresAt) : null;
        const active = !exp || exp.getTime() > Date.now();
        return { active, method: family.lastPaymentMethod ?? null, expiresAt: exp };
      }
    } catch (err) {
      console.error("getUserActiveSubscription: error checking subscription", err);
    }
    return { active: false, method: null, expiresAt: null };
  };

  // Returns true when a purchase proof (Apple original-transaction-id or Google
  // purchase token) is already bound to a DIFFERENT, still-active account. A
  // soft-deleted owner (userStatus === 'deleted') can never be logged into or
  // replayed from, so re-binding their orphaned proof to a new account is safe
  // and avoids locking a still-paying user out after they delete their account.
  const isProofBoundToAnotherActiveUser = async (
    bound: { primaryParentUserId: number } | undefined,
    currentUserId: number,
  ): Promise<boolean> => {
    if (!bound || bound.primaryParentUserId === currentUserId) return false;
    const owner = await storage.getUser(bound.primaryParentUserId);
    return Boolean(owner && owner.userStatus !== 'deleted');
  };

  // When the replay guard lets a different-owner proof through, that owner is
  // soft-deleted (see above) yet their family row still holds the proof. Before
  // re-binding it to the current user we must NULL it on that orphan row, or the
  // partial-unique index on the proof column would reject the new binding with a
  // 500. No-op when the proof is unbound or already owned by the current user.
  const releaseProofFromOrphan = async (
    bound: { id: number; primaryParentUserId: number } | undefined,
    currentUserId: number,
    field: "appleOriginalTransactionId" | "googlePurchaseToken",
  ): Promise<void> => {
    if (!bound || bound.primaryParentUserId === currentUserId) return;
    await storage.updateFamilyAccount(
      bound.id,
      field === "appleOriginalTransactionId"
        ? { appleOriginalTransactionId: null }
        : { googlePurchaseToken: null },
    );
  };

  // Middleware to reject legacy guest users (username starting with "guest_")
  // These users should be logged out and redirected to use the new in-memory guest mode
  const rejectLegacyGuest = (req: any, res: any, next: any) => {
    const user = req.user;
    if (user?.username?.startsWith("guest_")) {
      // Legacy guest detected - reject the request
      // The client will detect this and switch to pure guest mode
      return res.status(403).json({ 
        error: "Guest session expired. Please reload to continue as guest.",
        code: "LEGACY_GUEST_SESSION"
      });
    }
    next();
  };
  
  // Combined middleware for authenticated routes that should reject legacy guests
  const requireAuthAndRejectLegacyGuest = (req: any, res: any, next: any) => {
    if (!req.isAuthenticated() || !req.user) {
      return res.status(401).json({ error: "Authentication required" });
    }
    // Check for legacy guest after authentication
    if (req.user?.username?.startsWith("guest_")) {
      return res.status(403).json({ 
        error: "Guest session expired. Please reload to continue as guest.",
        code: "LEGACY_GUEST_SESSION"
      });
    }
    next();
  };
  
  // Global middleware to reject legacy guests on any authenticated request
  // This runs on all /api/* routes EXCEPT public ones (auth, word-lists/public, etc)
  const publicRoutes = [
    '/api/register',
    '/api/login',
    '/api/logout',
    '/api/user', // Allow /api/user so the auth.ts handler can properly logout legacy guests
    '/api/word-lists/public',
    '/api/app-version',
    '/api/leaderboard',
    '/api/words',
    '/api/auth/request-password-reset',
    '/api/auth/reset-password',
    '/api/auth/validate-reset-token',
    '/api/guest/pixabay-search', // Guest image search (no persistence)
    '/api/family/signup', // Family account creation
    '/api/school/signup', // School account creation
    '/objects',
  ];
  
  app.use('/api', (req: any, res: any, next: any) => {
    // Skip public routes
    const isPublicRoute = publicRoutes.some(route => 
      req.path === route || 
      req.path.startsWith(route + '/') ||
      req.originalUrl.startsWith(route)
    );
    
    if (isPublicRoute) {
      return next();
    }
    
    // If user is authenticated and is a legacy guest, reject them
    if (req.isAuthenticated() && req.user?.username?.startsWith("guest_")) {
      console.log(`Rejecting legacy guest ${req.user.username} on ${req.method} ${req.path}`);
      return res.status(403).json({ 
        error: "Guest session expired. Please reload to continue as guest.",
        code: "LEGACY_GUEST_SESSION"
      });
    }
    
    next();
  });

  app.get("/objects/:objectPath(*)", async (req, res) => {
    const objectStorageService = new ObjectStorageService();
    try {
      const objectFile = await objectStorageService.getObjectEntityFile(req.path);
      await objectStorageService.downloadObject(objectFile, res);
    } catch (error) {
      console.error("Error serving object:", error);
      if (error instanceof ObjectNotFoundError) {
        return res.sendStatus(404);
      }
      return res.sendStatus(500);
    }
  });

  // Password reset routes
  app.post("/api/auth/request-password-reset", async (req, res) => {
    try {
      const schema = z.object({
        identifier: z.string().min(1), // Can be username or email
      });
      
      const { identifier } = schema.parse(req.body);
      
      // Try to find user by username or email
      let user = await storage.getUserByUsername(identifier);
      if (!user) {
        user = await storage.getUserByEmail(identifier);
      }
      
      if (!user) {
        // Don't reveal whether user exists for security
        return res.json({ message: "If an account exists, a password reset email will be sent." });
      }
      
      // Security: Return generic message even if account lacks email to prevent account enumeration
      // This prevents attackers from determining which accounts exist
      if (!user.email) {
        console.log(`Password reset blocked for user ${user.username} (ID: ${user.id}) - no email on file`);
        // Return same generic message as successful case
        return res.json({ message: "If an account exists, a password reset email will be sent." });
      }
      
      // Use the verified email on file
      const emailToUse = user.email;
      
      // Generate secure random secret for the token
      const tokenSecret = crypto.randomBytes(32).toString('hex');
      
      // Hash the secret before storing (security: protect against database compromise)
      const hashedSecret = crypto.createHash('sha256').update(tokenSecret).digest('hex');
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour from now
      
      // Delete any existing unused tokens for this user to prevent multiple valid tokens
      await storage.deleteUnusedTokensForUser(user.id);
      
      // Save hashed secret to database (never store raw secret)
      const createdToken = await storage.createPasswordResetToken({
        userId: user.id,
        token: hashedSecret,
        expiresAt,
        used: false,
      });
      
      // Create two-part token: <tokenId>.<secret>
      // The ID is public, the secret is private and hashed in the database
      const fullToken = `${createdToken.id}.${tokenSecret}`;
      
      // Send full token in email (user needs this to reset password)
      await sendPasswordResetEmail(emailToUse, user.username, fullToken);
      
      res.json({ message: "If an account exists, a password reset email will be sent." });
    } catch (error) {
      console.error("Password reset request error:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Invalid request data", details: error.errors });
      }
      res.status(500).json({ error: "Failed to process password reset request" });
    }
  });

  app.get("/api/auth/verify-reset-token/:token", async (req, res) => {
    try {
      const { token: fullToken } = req.params;
      
      // Split the two-part token: <tokenId>.<secret>
      const parts = fullToken.split('.');
      if (parts.length !== 2) {
        return res.status(400).json({ error: "Invalid or expired reset token" });
      }
      
      const [tokenIdStr, providedSecret] = parts;
      const tokenId = parseInt(tokenIdStr, 10);
      
      if (isNaN(tokenId)) {
        return res.status(400).json({ error: "Invalid or expired reset token" });
      }
      
      // Fetch token by ID (constant time, no enumeration risk)
      const resetToken = await storage.getPasswordResetTokenById(tokenId);
      
      // Hash the provided secret for constant-time comparison
      const hashedProvidedSecret = crypto.createHash('sha256').update(providedSecret).digest('hex');
      
      // Security: Constant-time validation to prevent timing attacks
      const tokenExists = resetToken !== null && resetToken !== undefined;
      const secretsMatch = tokenExists && crypto.timingSafeEqual(
        Buffer.from(hashedProvidedSecret, 'hex'),
        Buffer.from(resetToken.token, 'hex')
      );
      const tokenUsed = tokenExists && resetToken.used;
      const tokenExpired = tokenExists && new Date() > resetToken.expiresAt;
      const isValid = tokenExists && secretsMatch && !tokenUsed && !tokenExpired;
      
      // Security: Use generic error message to prevent token enumeration attacks
      // Don't reveal whether token is invalid, expired, or already used
      if (!isValid) {
        return res.status(400).json({ error: "Invalid or expired reset token" });
      }
      
      res.json({ valid: true });
    } catch (error) {
      console.error("Token verification error:", error);
      res.status(500).json({ error: "Failed to verify reset token" });
    }
  });

  app.post("/api/auth/reset-password", async (req, res) => {
    try {
      const schema = z.object({
        token: z.string().min(1),
        newPassword: z.string().min(6),
      });
      
      const { token: fullToken, newPassword } = schema.parse(req.body);
      
      // Split the two-part token: <tokenId>.<secret>
      const parts = fullToken.split('.');
      if (parts.length !== 2) {
        return res.status(400).json({ error: "Invalid or expired reset token" });
      }
      
      const [tokenIdStr, providedSecret] = parts;
      const tokenId = parseInt(tokenIdStr, 10);
      
      if (isNaN(tokenId)) {
        return res.status(400).json({ error: "Invalid or expired reset token" });
      }
      
      // Fetch token by ID (constant time, no enumeration risk)
      const resetToken = await storage.getPasswordResetTokenById(tokenId);
      
      // Hash the provided secret for constant-time comparison
      const hashedProvidedSecret = crypto.createHash('sha256').update(providedSecret).digest('hex');
      
      // Security: Constant-time validation to prevent timing attacks
      const tokenExists = resetToken !== null && resetToken !== undefined;
      const secretsMatch = tokenExists && crypto.timingSafeEqual(
        Buffer.from(hashedProvidedSecret, 'hex'),
        Buffer.from(resetToken.token, 'hex')
      );
      const tokenUsed = tokenExists && resetToken.used;
      const tokenExpired = tokenExists && new Date() > resetToken.expiresAt;
      const isValid = tokenExists && secretsMatch && !tokenUsed && !tokenExpired;
      
      // Security: Use generic error message to prevent token enumeration attacks
      // Don't reveal whether token is invalid, expired, or already used
      if (!isValid) {
        return res.status(400).json({ error: "Invalid or expired reset token" });
      }
      
      // Hash the new password
      const hashedPassword = await hashPassword(newPassword);
      
      // Update user's password
      await storage.updateUserPassword(resetToken.userId, hashedPassword);
      
      // Mark this token as used
      await storage.markTokenAsUsed(resetToken.id);
      
      // Delete all other unused tokens for this user to ensure no lingering reset links
      await storage.deleteUnusedTokensForUser(resetToken.userId);
      
      res.json({ message: "Password successfully reset" });
    } catch (error) {
      console.error("Password reset error:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Invalid request data", details: error.errors });
      }
      res.status(500).json({ error: "Failed to reset password" });
    }
  });

  // Contact/Feedback email endpoint
  app.post("/api/contact", async (req, res) => {
    try {
      const schema = z.object({
        name: z.string().min(1, "Name is required"),
        email: z.string().email("Valid email is required"),
        message: z.string().min(10, "Message must be at least 10 characters"),
      });
      
      const { name, email, message } = schema.parse(req.body);
      
      const devTeamEmail = "support@spellingplayground.com";
      
      await sendContactEmail(name, email, message, devTeamEmail);
      
      res.json({ message: "Message sent successfully" });
    } catch (error) {
      console.error("Contact email error:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Invalid request data", details: error.errors });
      }
      res.status(500).json({ error: "Failed to send message" });
    }
  });

  // App version endpoint - version auto-increments on production startup
  app.get("/api/app-version", async (req, res) => {
    try {
      // Use APP_VERSION as fallback when no DB value exists
      const version = await storage.getAppSetting("app_version") || APP_VERSION;
      res.json({ version });
    } catch (error) {
      console.error("Error getting app version:", error);
      res.status(500).json({ error: "Failed to get app version" });
    }
  });

  // Avatar upload endpoint
  const avatarUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
    fileFilter: (req, file, cb) => {
      if (file.mimetype.startsWith('image/')) {
        cb(null, true);
      } else {
        cb(new Error('Only image files are allowed'));
      }
    }
  });

  app.post("/api/upload-avatar", avatarUpload.single('avatar'), async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "No file uploaded" });
      }

      const objectStorageService = new ObjectStorageService();
      const contentType = req.file.mimetype || 'image/jpeg';
      
      // uploadImageBuffer handles deduplication and returns /objects/images/{hash}.{ext}
      const avatarUrl = await objectStorageService.uploadImageBuffer(
        req.file.buffer,
        contentType
      );

      res.json({ avatarUrl });
    } catch (error) {
      console.error("Avatar upload error:", error);
      res.status(500).json({ error: "Failed to upload avatar" });
    }
  });

  // Update user profile
  app.patch("/api/user/profile", async (req, res) => {
    try {
      if (!req.isAuthenticated() || !req.user) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      // Validate request body with zod schema
      const profileUpdateSchema = z.object({
        firstName: z.string().max(100).optional(),
        lastName: z.string().max(100).optional(),
        email: z.string().email("Invalid email address").max(255).optional().nullable(),
        selectedAvatar: z.string().max(500).optional(),
      });
      
      const validationResult = profileUpdateSchema.safeParse(req.body);
      if (!validationResult.success) {
        return res.status(400).json({ 
          error: "Validation failed", 
          details: validationResult.error.flatten() 
        });
      }
      
      const { firstName, lastName, email, selectedAvatar } = validationResult.data;
      
      // Build updates object with only provided fields
      const updates: { firstName?: string; lastName?: string; email?: string; selectedAvatar?: string } = {};
      if (firstName !== undefined) updates.firstName = firstName;
      if (lastName !== undefined) updates.lastName = lastName;
      if (email !== undefined && email !== null) updates.email = email;
      if (selectedAvatar !== undefined) updates.selectedAvatar = selectedAvatar;

      if (Object.keys(updates).length === 0) {
        return res.status(400).json({ error: "No fields to update" });
      }

      // Check for email uniqueness if email is being updated
      if (email && email !== req.user.email) {
        const existingUser = await storage.getUserByEmail(email);
        if (existingUser && existingUser.id !== req.user.id) {
          return res.status(400).json({ error: "Email is already in use by another account" });
        }
      }

      const updatedUser = await storage.updateUserProfile(req.user.id, updates);
      res.json(updatedUser);
    } catch (error) {
      console.error("Profile update error:", error);
      res.status(500).json({ error: "Failed to update profile" });
    }
  });
  
  app.get("/api/words/by-text/:word", async (req, res) => {
    try {
      // Normalize to lowercase for case-insensitive lookup
      const wordText = req.params.word.toLowerCase();
      const word = await storage.getWordByText(wordText);
      
      if (!word) {
        return res.status(404).json({ error: "Word not found" });
      }
      
      res.json(word);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch word" });
    }
  });

  // Bulk fetch word metadata - single query for multiple words
  app.post("/api/words/bulk-by-text", async (req, res) => {
    try {
      const { words: wordTexts } = req.body;
      
      if (!Array.isArray(wordTexts)) {
        return res.status(400).json({ error: "words must be an array" });
      }
      
      if (wordTexts.length > 500) {
        return res.status(400).json({ error: "Maximum 500 words per request" });
      }
      
      const foundWords = await storage.getWordsByTexts(wordTexts);
      
      // Return as a map for easy lookup by word text
      const wordMap: Record<string, typeof foundWords[0]> = {};
      for (const word of foundWords) {
        wordMap[word.word] = word;
      }
      
      res.json(wordMap);
    } catch (error) {
      console.error("Error in bulk word fetch:", error);
      res.status(500).json({ error: "Failed to fetch words" });
    }
  });

  app.post("/api/sessions", requireAuthAndRejectLegacyGuest, requireFamilySubscription, async (req, res) => {
    try {
      // Normalize legacy "standard" mode to "practice"
      const normalizedData = {
        ...req.body,
        gameMode: req.body.gameMode === "standard" ? "practice" : req.body.gameMode
      };
      const sessionData = insertGameSessionSchema.parse(normalizedData);
      const session = await storage.createGameSession(sessionData);
      res.json(session);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Invalid session data", details: error.errors });
      }
      res.status(500).json({ error: "Failed to create game session" });
    }
  });

  app.get("/api/sessions/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        return res.status(400).json({ error: "Invalid session ID" });
      }
      
      const session = await storage.getGameSession(id);
      if (!session) {
        return res.status(404).json({ error: "Session not found" });
      }
      res.json(session);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch session" });
    }
  });

  app.patch("/api/sessions/:id", requireAuthAndRejectLegacyGuest, requireFamilySubscription, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        return res.status(400).json({ error: "Invalid session ID" });
      }
      
      // Convert completedAt string to Date object if present
      const updates = { ...req.body };
      if (updates.completedAt && typeof updates.completedAt === 'string') {
        updates.completedAt = new Date(updates.completedAt);
      }
      
      // Normalize legacy "standard" mode to "practice" if present in updates
      if (updates.gameMode === "standard") {
        updates.gameMode = "practice";
      }
      
      // First update the session
      const session = await storage.updateGameSession(id, updates);
      
      if (!session) {
        return res.status(404).json({ error: "Session not found" });
      }
      
      // Only increment user stars after successful session update
      if (updates.starsEarned && updates.starsEarned > 0 && session.userId) {
        await storage.incrementUserStars(session.userId, updates.starsEarned);
        console.log(`⭐ Incremented user ${session.userId} stars by ${updates.starsEarned}`);
      }
      
      res.json(session);
    } catch (error) {
      console.error(`❌ Failed to update session ${req.params.id}:`, error);
      res.status(500).json({ error: "Failed to update session" });
    }
  });

  app.get("/api/leaderboard", async (req, res) => {
    try {
      const gameMode = req.query.gameMode as string | undefined;
      const limit = 10; // Always show top 10 only
      
      const scores = await storage.getTopScores(gameMode, limit);
      res.json(scores);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch leaderboard" });
    }
  });

  app.post("/api/leaderboard", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const { insertLeaderboardScoreSchema } = await import("@shared/schema");
      // Normalize legacy "standard" mode to "practice"
      const normalizedData = {
        ...req.body,
        gameMode: req.body.gameMode === "standard" ? "practice" : req.body.gameMode
      };
      const scoreData = insertLeaderboardScoreSchema.parse(normalizedData);
      const score = await storage.createLeaderboardScore(scoreData);
      res.json(score);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Invalid score data", details: error.errors });
      }
      res.status(500).json({ error: "Failed to save score" });
    }
  });

  app.get("/api/achievements/user/:userId", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const user = req.user as any;
      
      // Only allow users to view their own achievements
      if (user.id !== userId) {
        return res.status(403).json({ error: "You can only view your own achievements" });
      }
      
      const achievements = await storage.getUserAchievements(userId);
      res.json(achievements);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch achievements" });
    }
  });

  app.post("/api/streaks/increment", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      await storage.incrementWordStreak(req.user!.id);
      res.json({ success: true });
    } catch (error) {
      console.error("Error incrementing streak:", error);
      res.status(500).json({ error: "Failed to increment streak" });
    }
  });

  app.post("/api/streaks/reset", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      await storage.resetWordStreak(req.user!.id);
      res.json({ success: true });
    } catch (error) {
      console.error("Error resetting streak:", error);
      res.status(500).json({ error: "Failed to reset streak" });
    }
  });

  app.get("/api/stats/user/:userId", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const requestedUserId = parseInt(req.params.userId);
      const user = req.user as any;
      
      // Only allow users to view their own stats
      if (user.id !== requestedUserId) {
        return res.status(403).json({ error: "You can only view your own stats" });
      }

      const dateFilter = req.query.dateFilter as string || "all";
      const timezone = (req.query.timezone as string) || 'UTC';
      
      // Let PostgreSQL handle timezone conversion using AT TIME ZONE
      const stats = await storage.getUserStats(user.id, dateFilter, timezone);
      res.json(stats);
    } catch (error) {
      console.error("Error fetching user stats:", error);
      res.status(500).json({ error: "Failed to fetch stats" });
    }
  });

  app.post("/api/achievements", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const { insertAchievementSchema } = await import("@shared/schema");
      // Normalize legacy "standard" mode to "practice" in completedModes array
      const normalizedData = {
        ...req.body,
        completedModes: req.body.completedModes 
          ? req.body.completedModes.map((mode: string) => mode === "standard" ? "practice" : mode)
          : []
      };
      const achievementData = insertAchievementSchema.parse(normalizedData);
      const achievement = await storage.upsertAchievement(achievementData);
      res.json(achievement);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Invalid achievement data", details: error.errors });
      }
      res.status(500).json({ error: "Failed to save achievement" });
    }
  });

  app.get("/api/user-items", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const user = req.user as any;
      const items = await storage.getUserItems(user.id);
      const { SHOP_ITEMS } = await import("@shared/schema");
      
      res.json({
        stars: user.stars || 0,
        inventory: items,
        catalog: SHOP_ITEMS,
      });
    } catch (error) {
      console.error("Error fetching user items:", error);
      res.status(500).json({ error: "Failed to fetch user items" });
    }
  });

  app.get("/api/user-items/list", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const user = req.user as any;
      const items = await storage.getUserItems(user.id);
      
      res.json(items);
    } catch (error) {
      console.error("Error fetching user items list:", error);
      res.status(500).json({ error: "Failed to fetch user items list" });
    }
  });

  app.post("/api/user-items/purchase", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const { itemId, quantity = 1 } = req.body;
      
      if (!itemId || typeof itemId !== 'string') {
        return res.status(400).json({ error: "Invalid item ID" });
      }

      const { SHOP_ITEMS } = await import("@shared/schema");
      type ShopItemIdType = keyof typeof SHOP_ITEMS;
      
      if (!(itemId in SHOP_ITEMS)) {
        return res.status(400).json({ error: "Item not found in catalog" });
      }

      const user = req.user as any;
      const result = await storage.purchaseItem(user.id, itemId as ShopItemIdType, quantity);
      
      if (!result.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({
        success: true,
        newStarBalance: result.newStarBalance,
        newItemQuantity: result.newItemQuantity,
      });
    } catch (error) {
      console.error("Error purchasing item:", error);
      res.status(500).json({ error: "Failed to purchase item" });
    }
  });

  app.post("/api/user-items/use", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const { itemId, quantity = 1 } = req.body;
      
      if (!itemId || typeof itemId !== 'string') {
        return res.status(400).json({ error: "Invalid item ID" });
      }

      const { SHOP_ITEMS } = await import("@shared/schema");
      type ShopItemIdType = keyof typeof SHOP_ITEMS;
      
      if (!(itemId in SHOP_ITEMS)) {
        return res.status(400).json({ error: "Item not found in catalog" });
      }

      const user = req.user as any;
      const result = await storage.useItem(user.id, itemId as ShopItemIdType, quantity);
      
      if (!result.success) {
        return res.status(400).json({ error: result.error });
      }

      res.json({
        success: true,
        remainingQuantity: result.remainingQuantity,
      });
    } catch (error) {
      console.error("Error using item:", error);
      res.status(500).json({ error: "Failed to use item" });
    }
  });

  // User preferences endpoints
  app.get("/api/preferences", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ error: "Unauthorized" });
    const user = req.user as any;
    try {
      const prefs = await storage.getUserPreferences(user.id);
      res.json(prefs);
    } catch (error) {
      console.error("Error fetching user preferences:", error);
      res.status(500).json({ error: "Failed to fetch preferences" });
    }
  });

  app.patch("/api/preferences", async (req, res) => {
    if (!req.isAuthenticated()) return res.status(401).json({ error: "Unauthorized" });
    const user = req.user as any;
    try {
      const allowed = [
        "gameGradeFilter", "gameCreatedByFilter", "gameHideMastered",
        "gameSpecificAuthorSearch",
        "wordListGradeFilter", "wordListCreatedByFilter", "wordListHideMastered",
        "wordListActiveTab", "wordListSpecificAuthorSearch",
        "statsDateFilter",
      ];
      const updates: Record<string, any> = {};
      for (const key of allowed) {
        if (key in req.body) updates[key] = req.body[key];
      }
      const prefs = await storage.upsertUserPreferences(user.id, updates);
      res.json(prefs);
    } catch (error) {
      console.error("Error updating user preferences:", error);
      res.status(500).json({ error: "Failed to update preferences" });
    }
  });

  // Public word validation endpoint (no authentication required)
  // Used by guest users to validate words before adding to word lists
  app.post("/api/validate-words", async (req, res) => {
    try {
      const { words } = req.body;
      
      if (!Array.isArray(words) || words.length === 0) {
        return res.status(400).json({ error: "Words array is required" });
      }
      
      // Limit to prevent abuse (max 50 words per request)
      if (words.length > 50) {
        return res.status(400).json({ error: "Maximum 50 words per validation request" });
      }
      
      // Check for inappropriate content first
      const { containsInappropriateContent, validateWords: validateProfanity } = await import("./contentModeration");
      const profanityCheck = validateProfanity(words);
      
      if (!profanityCheck.isValid) {
        return res.status(400).json({ 
          error: "Inappropriate content detected", 
          details: `The following words are not appropriate for children: ${profanityCheck.inappropriateWords.join(", ")}`,
          inappropriateWords: profanityCheck.inappropriateWords
        });
      }
      
      // Normalize words to lowercase for validation
      const wordsArray = words.map((word: string) => word.toLowerCase().trim());
      
      // Validate words against dictionaries
      const { validateWords: validateDictionary } = await import("./services/dictionaryValidation");
      const validationResult = await validateDictionary(wordsArray, storage);
      
      // Check if all words were skipped due to API failures
      if (validationResult.skipped.length === wordsArray.length) {
        return res.status(503).json({ 
          error: "Dictionary validation temporarily unavailable",
          details: "Please try again in a moment"
        });
      }
      
      res.json({
        valid: validationResult.valid,
        invalid: validationResult.invalid,
        skipped: validationResult.skipped,
      });
    } catch (error) {
      console.error("Error validating words:", error);
      res.status(500).json({ error: "Failed to validate words" });
    }
  });

  app.post("/api/word-lists", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      // Free accounts can only create private word lists
      const user = req.user as Express.User;
      if (user.accountType === 'free' && req.body.visibility && req.body.visibility !== 'private') {
        return res.status(403).json({ 
          error: "Free accounts can only create private word lists. Upgrade to a Family or School account to share word lists." 
        });
      }
      // Force private visibility for free accounts
      if (user.accountType === 'free') {
        req.body.visibility = 'private';
      }

      // Validate list name and words for inappropriate content before processing
      const { containsInappropriateContent, validateWords } = await import("./contentModeration");
      
      // Check list name
      if (req.body.name && containsInappropriateContent(req.body.name)) {
        return res.status(400).json({ 
          error: "Inappropriate content detected", 
          details: `The list name contains inappropriate content for children. Please choose a different name.` 
        });
      }
      
      // Check words array
      if (Array.isArray(req.body.words)) {
        const validation = validateWords(req.body.words);
        
        if (!validation.isValid) {
          return res.status(400).json({ 
            error: "Inappropriate content detected", 
            details: `The following words are not appropriate for children: ${validation.inappropriateWords.join(", ")}` 
          });
        }
      }

      // Normalize words to lowercase for validation
      const wordsArray = Array.isArray(req.body.words) 
        ? req.body.words.map((word: string) => word.toLowerCase().trim())
        : req.body.words;

      // Validate words against dictionaries
      const { validateWords: validateDictionary } = await import("./services/dictionaryValidation");
      const validationResult = await validateDictionary(wordsArray, storage);
      
      // Check if all words were skipped due to API failures
      if (validationResult.skipped.length === wordsArray.length) {
        return res.status(503).json({ 
          error: "Dictionary validation temporarily unavailable",
          details: "Please try again in a moment"
        });
      }
      
      // Use only valid words for the list
      const finalWords = validationResult.valid;
      
      // If no valid words remain, reject the request
      if (finalWords.length === 0) {
        return res.status(400).json({
          error: "No valid words found",
          details: "All words were either invalid or not found in the dictionary",
          removedWords: validationResult.invalid,
          skippedWords: validationResult.skipped
        });
      }

      const listData = insertCustomWordListSchema.parse({
        ...req.body,
        words: finalWords,
        userId: req.user!.id,
      });
      
      // Validate group requirements BEFORE creating the word list
      if (listData.visibility === 'groups') {
        if (!req.body.groupIds || !Array.isArray(req.body.groupIds) || req.body.groupIds.length === 0) {
          return res.status(400).json({ error: "Groups visibility requires at least one group to be selected" });
        }
        // Validate that user owns or is a member of all specified groups
        for (const groupId of req.body.groupIds) {
          const group = await storage.getUserGroup(groupId);
          if (!group) {
            return res.status(400).json({ error: `Group ${groupId} not found` });
          }
          const isOwner = group.ownerUserId === req.user!.id;
          const isMember = await storage.isUserGroupMember(req.user!.id, groupId);
          if (!isOwner && !isMember) {
            return res.status(403).json({ error: `You do not have access to group: ${group.name}` });
          }
        }
      }
      
      const wordList = await storage.createCustomWordList(listData);
      
      // Persist group mappings if visibility is 'groups'
      if (listData.visibility === 'groups' && req.body.groupIds && Array.isArray(req.body.groupIds)) {
        await storage.setWordListSharedGroups(wordList.id, req.body.groupIds);
      }
      
      // Auto-share with family children if user is a family parent
      const familyMember = await storage.getFamilyMemberByUserId(req.user!.id);
      if (familyMember && familyMember.role === "parent") {
        await storage.shareWordListWithFamilyChildren(wordList.id, familyMember.familyId);
      }
      
      let illustrationJobId: number | undefined;
      if (listData.assignImages !== false) {
        const jobService = new IllustrationJobService();
        illustrationJobId = await jobService.createJob(wordList.id);
      }
      
      // Build response with validation feedback
      const response: any = {
        ...wordList,
        ...(illustrationJobId && { illustrationJobId }),
      };
      
      // Include removed and skipped words if any
      if (validationResult.invalid.length > 0 || validationResult.skipped.length > 0) {
        response.removedWords = validationResult.invalid;
        response.skippedWords = validationResult.skipped;
      }
      
      res.json(response);
    } catch (error) {
      if (error instanceof z.ZodError) {
        console.error("Validation error creating word list:", error.errors);
        return res.status(400).json({ error: "Invalid word list data", details: error.errors });
      }
      console.error("Error creating word list:", error);
      res.status(500).json({ error: "Failed to create word list", message: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/api/word-lists", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const wordLists = await storage.getUserCustomWordLists(req.user!.id);
      res.json(wordLists);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch word lists" });
    }
  });

  app.get("/api/word-lists/public", async (req, res) => {
    try {
      const wordLists = await storage.getPublicCustomWordLists();
      res.json(wordLists);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch public word lists" });
    }
  });

  app.get("/api/word-lists/shared-with-me", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const wordLists = await storage.getGroupSharedWordLists(req.user!.id);
      res.json(wordLists);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch shared word lists" });
    }
  });

  // Generated Word Lists endpoints - grade-level word lists for quick practice
  app.get("/api/generated-word-lists/grades", async (req, res) => {
    try {
      const { getAvailableGradeLevels } = await import('./services/gradeWordLists');
      const grades = getAvailableGradeLevels();
      res.json(grades);
    } catch (error) {
      console.error("Error fetching grade levels:", error);
      res.status(500).json({ error: "Failed to fetch grade levels" });
    }
  });

  app.get("/api/generated-word-lists/:gradeId", async (req, res) => {
    try {
      const { getRandomWordsFromGrade, getGradeWordCount } = await import('./services/gradeWordLists');
      const { gradeId } = req.params;
      
      // Parse count with default of 10 if not provided
      const rawCount = req.query.count !== undefined ? parseInt(req.query.count as string) : 10;
      
      // Validate that it's a valid number
      if (isNaN(rawCount)) {
        return res.status(400).json({ error: "Invalid count parameter. Must be a number between 5 and 100." });
      }
      
      // Clamp to 5-100 range
      const count = Math.max(5, Math.min(100, rawCount));
      
      const words = getRandomWordsFromGrade(gradeId, count);
      if (!words) {
        return res.status(404).json({ error: "Grade level not found" });
      }
      
      const totalWords = getGradeWordCount(gradeId);
      res.json({ words, totalWords, requestedCount: rawCount, actualCount: words.length });
    } catch (error) {
      console.error("Error generating word list:", error);
      res.status(500).json({ error: "Failed to generate word list" });
    }
  });

  // Hidden Word Lists endpoints - MUST be before /api/word-lists/:id to avoid route conflict
  app.get("/api/word-lists/hidden", requirePaidAccount, async (req, res) => {
    try {
      const userId = (req.user as any).id;
      const hiddenLists = await storage.getUserHiddenWordLists(userId);
      res.json(hiddenLists);
    } catch (error) {
      console.error("Error fetching hidden word lists:", error);
      res.status(500).json({ error: "Failed to fetch hidden word lists" });
    }
  });

  app.post("/api/word-lists/:id/hide", requirePaidAccount, async (req, res) => {
    try {
      const userId = (req.user as any).id;
      const wordListId = parseInt(req.params.id);
      
      if (isNaN(wordListId)) {
        return res.status(400).json({ error: "Invalid word list ID" });
      }
      
      const hidden = await storage.hideWordList(userId, wordListId);
      res.status(201).json(hidden);
    } catch (error) {
      console.error("Error hiding word list:", error);
      res.status(500).json({ error: "Failed to hide word list" });
    }
  });

  app.delete("/api/word-lists/:id/hide", requirePaidAccount, async (req, res) => {
    try {
      const userId = (req.user as any).id;
      const wordListId = parseInt(req.params.id);
      
      if (isNaN(wordListId)) {
        return res.status(400).json({ error: "Invalid word list ID" });
      }
      
      await storage.unhideWordList(userId, wordListId);
      res.json({ success: true });
    } catch (error) {
      console.error("Error unhiding word list:", error);
      res.status(500).json({ error: "Failed to unhide word list" });
    }
  });

  app.get("/api/word-lists/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        return res.status(400).json({ error: "Invalid word list ID" });
      }

      const wordList = await storage.getCustomWordList(id);
      if (!wordList) {
        return res.status(404).json({ error: "Word list not found" });
      }

      // Check access based on visibility
      if (wordList.visibility === 'public') {
        // Public lists are accessible to everyone
      } else if (!req.isAuthenticated()) {
        return res.status(403).json({ error: "Authentication required" });
      } else {
        // For private and groups visibility, first check if user is a participant in an H2H challenge
        // This allows opponents to access word lists for challenges regardless of visibility
        const isH2HParticipant = await storage.isUserParticipantInActiveChallenge(req.user!.id, id);
        
        if (!isH2HParticipant) {
          // Not an H2H participant, check normal visibility rules
          if (wordList.visibility === 'private' && req.user!.id !== wordList.userId) {
            // Check if list is directly shared with the user (e.g., family sharing)
            const isDirectlyShared = await storage.isWordListDirectlySharedWithUser(id, req.user!.id);
            if (!isDirectlyShared) {
              return res.status(403).json({ error: "Access denied" });
            }
          } else if (wordList.visibility === 'groups') {
            // Check if user is owner or member of any groups this list is shared with
            const isOwner = req.user!.id === wordList.userId;
            const isMember = await storage.isUserMemberOfWordListGroups(req.user!.id, id);
            
            if (!isOwner && !isMember) {
              return res.status(403).json({ error: "Access denied - group membership required" });
            }
          }
        }
        // H2H participants can access regardless of visibility
      }

      res.json(wordList);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch word list" });
    }
  });

  app.put("/api/word-lists/:id", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        return res.status(400).json({ error: "Invalid word list ID" });
      }

      const existingList = await storage.getCustomWordList(id);
      if (!existingList) {
        return res.status(404).json({ error: "Word list not found" });
      }

      // Check if user is owner or co-owner
      const isOwner = existingList.userId === req.user!.id;
      const isCoOwner = await storage.isWordListCoOwner(id, req.user!.id);
      
      if (!isOwner && !isCoOwner) {
        return res.status(403).json({ error: "Access denied" });
      }

      // Free accounts can only have private word lists
      const user = req.user as Express.User;
      if (user.accountType === 'free' && req.body.visibility && req.body.visibility !== 'private') {
        return res.status(403).json({ 
          error: "Free accounts can only have private word lists. Upgrade to a Family or School account to share word lists." 
        });
      }
      // Force private visibility for free accounts
      if (user.accountType === 'free') {
        req.body.visibility = 'private';
      }

      // Validate list name and words for inappropriate content before processing
      const { containsInappropriateContent, validateWords } = await import("./contentModeration");
      
      // Check list name if provided
      if (req.body.name && containsInappropriateContent(req.body.name)) {
        return res.status(400).json({ 
          error: "Inappropriate content detected", 
          details: `The list name contains inappropriate content for children. Please choose a different name.` 
        });
      }
      
      // Check words array if provided
      if (req.body.words && Array.isArray(req.body.words)) {
        const validation = validateWords(req.body.words);
        
        if (!validation.isValid) {
          return res.status(400).json({ 
            error: "Inappropriate content detected", 
            details: `The following words are not appropriate for children: ${validation.inappropriateWords.join(", ")}` 
          });
        }
      }

      // Normalize words to lowercase for validation if words array is being updated
      let wordsArray = req.body.words && Array.isArray(req.body.words)
        ? req.body.words.map((word: string) => word.toLowerCase().trim())
        : undefined;

      // Validate words against dictionaries if words are being updated
      let validationResult: { valid: string[]; invalid: string[]; skipped: string[] } | undefined;
      if (wordsArray) {
        const { validateWords: validateDictionary } = await import("./services/dictionaryValidation");
        validationResult = await validateDictionary(wordsArray, storage);
        
        // Check if all words were skipped due to API failures
        if (validationResult.skipped.length === wordsArray.length) {
          return res.status(503).json({ 
            error: "Dictionary validation temporarily unavailable",
            details: "Please try again in a moment"
          });
        }
        
        // Use only valid words
        wordsArray = validationResult.valid;
        
        // If no valid words remain, reject the request
        if (wordsArray.length === 0) {
          return res.status(400).json({
            error: "No valid words found",
            details: "All words were either invalid or not found in the dictionary",
            removedWords: validationResult.invalid,
            skippedWords: validationResult.skipped
          });
        }
      }

      const bodyData = wordsArray 
        ? { ...req.body, words: wordsArray }
        : req.body;

      const updates = insertCustomWordListSchema.partial().parse(bodyData);
      
      // Determine final visibility after this update
      const finalVisibility = updates.visibility !== undefined ? updates.visibility : existingList.visibility;
      const isChangingToGroups = updates.visibility === 'groups';
      const isChangingFromGroups = existingList.visibility === 'groups' && updates.visibility !== undefined && updates.visibility !== 'groups';
      const hasGroupsVisibility = existingList.visibility === 'groups';
      
      // If explicitly changing to 'groups', groupIds must be provided
      if (isChangingToGroups) {
        if (!req.body.groupIds || !Array.isArray(req.body.groupIds) || req.body.groupIds.length === 0) {
          return res.status(400).json({ error: "Groups visibility requires at least one group to be selected" });
        }
      }
      
      // If groupIds are provided, validate them (whether changing visibility or not)
      if (req.body.groupIds !== undefined && Array.isArray(req.body.groupIds)) {
        if (req.body.groupIds.length === 0 && (isChangingToGroups || hasGroupsVisibility)) {
          return res.status(400).json({ error: "Groups visibility requires at least one group to be selected" });
        }
        // Validate that user owns or is a member of all specified groups
        for (const groupId of req.body.groupIds) {
          const group = await storage.getUserGroup(groupId);
          if (!group) {
            return res.status(400).json({ error: `Group ${groupId} not found` });
          }
          const isOwner = group.ownerUserId === req.user!.id;
          const isMember = await storage.isUserGroupMember(req.user!.id, groupId);
          if (!isOwner && !isMember) {
            return res.status(403).json({ error: `You do not have access to group: ${group.name}` });
          }
        }
      }
      
      const updatedList = await storage.updateCustomWordList(id, updates);
      
      if (!updatedList) {
        return res.status(500).json({ error: "Failed to update word list" });
      }
      
      // Handle group mappings based on visibility changes
      if (isChangingFromGroups) {
        // Changing FROM 'groups' to 'private' or 'public' - remove all group mappings
        await storage.setWordListSharedGroups(id, []);
      } else if (finalVisibility === 'groups' && req.body.groupIds !== undefined && Array.isArray(req.body.groupIds)) {
        // Visibility is or remains 'groups' and groupIds are provided - update mappings
        await storage.setWordListSharedGroups(id, req.body.groupIds);
      }
      // If visibility is 'groups' but groupIds not provided, keep existing mappings (no action needed)
      
      // If words were updated, check for new words and trigger image enrichment (if assignImages is enabled)
      let illustrationJobId: number | undefined;
      const shouldAssignImages = updates.assignImages !== undefined ? updates.assignImages : updatedList.assignImages;
      
      if (shouldAssignImages !== false && updates.words && Array.isArray(updates.words)) {
        const oldWords = new Set(existingList.words.map((w: string) => w.toLowerCase()));
        const newWords = updates.words.filter((w: string) => !oldWords.has(w.toLowerCase()));
        
        if (newWords.length > 0) {
          const jobService = new IllustrationJobService();
          illustrationJobId = await jobService.createJob(updatedList.id);
        }
      }
      
      // Build response with validation feedback
      const response: any = {
        ...updatedList,
        ...(illustrationJobId && { illustrationJobId }),
      };
      
      // Include removed and skipped words if any (only if words were updated)
      if (validationResult && (validationResult.invalid.length > 0 || validationResult.skipped.length > 0)) {
        response.removedWords = validationResult.invalid;
        response.skippedWords = validationResult.skipped;
      }
      
      res.json(response);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Invalid word list data", details: error.errors });
      }
      res.status(500).json({ error: "Failed to update word list" });
    }
  });

  app.delete("/api/word-lists/:id", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        return res.status(400).json({ error: "Invalid word list ID" });
      }

      const existingList = await storage.getCustomWordList(id);
      if (!existingList) {
        return res.status(404).json({ error: "Word list not found" });
      }

      // Check if user is owner or co-owner
      const isOwner = existingList.userId === req.user!.id;
      const isCoOwner = await storage.isWordListCoOwner(id, req.user!.id);
      
      if (!isOwner && !isCoOwner) {
        return res.status(403).json({ error: "Access denied" });
      }

      await storage.deleteCustomWordList(id);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to delete word list" });
    }
  });

  // Get co-owners for a word list
  app.get("/api/word-lists/:id/co-owners", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        return res.status(400).json({ error: "Invalid word list ID" });
      }

      const wordList = await storage.getCustomWordList(id);
      if (!wordList) {
        return res.status(404).json({ error: "Word list not found" });
      }

      // Only owner or co-owners can view co-owners
      const isOwner = wordList.userId === req.user!.id;
      const isCoOwner = await storage.isWordListCoOwner(id, req.user!.id);
      
      if (!isOwner && !isCoOwner) {
        return res.status(403).json({ error: "Access denied" });
      }

      const coOwners = await storage.getWordListCoOwners(id);
      
      // Get user details for each co-owner
      const coOwnersWithDetails = await Promise.all(
        coOwners.map(async (co) => {
          const user = await storage.getUser(co.coOwnerUserId);
          return {
            ...co,
            username: user?.username,
            firstName: user?.firstName,
            lastName: user?.lastName,
          };
        })
      );

      res.json(coOwnersWithDetails);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch co-owners" });
    }
  });

  // Add a co-owner to a word list
  app.post("/api/word-lists/:id/co-owners", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      // Only teachers can add co-owners
      if (req.user!.role !== "teacher") {
        return res.status(403).json({ error: "Only teachers can add co-owners" });
      }

      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        return res.status(400).json({ error: "Invalid word list ID" });
      }

      const { coOwnerUserId } = req.body;
      if (!coOwnerUserId || typeof coOwnerUserId !== "number") {
        return res.status(400).json({ error: "Co-owner user ID is required" });
      }

      const wordList = await storage.getCustomWordList(id);
      if (!wordList) {
        return res.status(404).json({ error: "Word list not found" });
      }

      // Only owner or existing co-owners can add new co-owners
      const isOwner = wordList.userId === req.user!.id;
      const isCoOwner = await storage.isWordListCoOwner(id, req.user!.id);
      
      if (!isOwner && !isCoOwner) {
        return res.status(403).json({ error: "Access denied" });
      }

      // Verify the new co-owner is a teacher
      const newCoOwner = await storage.getUser(coOwnerUserId);
      if (!newCoOwner) {
        return res.status(404).json({ error: "User not found" });
      }
      if (newCoOwner.role !== "teacher") {
        return res.status(400).json({ error: "Co-owners must be teachers" });
      }

      // Cannot add owner as co-owner
      if (coOwnerUserId === wordList.userId) {
        return res.status(400).json({ error: "Cannot add owner as co-owner" });
      }

      // Check if already a co-owner
      const isAlreadyCoOwner = await storage.isWordListCoOwner(id, coOwnerUserId);
      if (isAlreadyCoOwner) {
        return res.status(400).json({ error: "User is already a co-owner" });
      }

      const coOwner = await storage.addWordListCoOwner(id, coOwnerUserId);
      res.json(coOwner);
    } catch (error) {
      res.status(500).json({ error: "Failed to add co-owner" });
    }
  });

  // Remove a co-owner from a word list
  app.delete("/api/word-lists/:id/co-owners/:coOwnerUserId", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const coOwnerUserId = parseInt(req.params.coOwnerUserId);
      
      if (isNaN(id) || isNaN(coOwnerUserId)) {
        return res.status(400).json({ error: "Invalid IDs" });
      }

      const wordList = await storage.getCustomWordList(id);
      if (!wordList) {
        return res.status(404).json({ error: "Word list not found" });
      }

      // Only owner or co-owners can remove co-owners
      const isOwner = wordList.userId === req.user!.id;
      const isCoOwner = await storage.isWordListCoOwner(id, req.user!.id);
      
      if (!isOwner && !isCoOwner) {
        return res.status(403).json({ error: "Access denied" });
      }

      await storage.removeWordListCoOwner(id, coOwnerUserId);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to remove co-owner" });
    }
  });

  // Get list of teachers for co-owner selection
  app.get("/api/teachers", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      // Only teachers can view the teacher list
      if (req.user!.role !== "teacher") {
        return res.status(403).json({ error: "Access denied" });
      }

      const teachers = await storage.getTeachers();
      
      // Filter out current user and return minimal info
      const teacherList = teachers
        .filter(t => t.id !== req.user!.id)
        .map(t => ({
          id: t.id,
          username: t.username,
          firstName: t.firstName,
          lastName: t.lastName,
        }));

      res.json(teacherList);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch teachers" });
    }
  });

  // Search teachers by name, email, or username
  app.get("/api/teachers/search", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      // Only teachers can search for other teachers
      if (req.user!.role !== "teacher") {
        return res.status(403).json({ error: "Access denied" });
      }

      const query = req.query.q as string;
      if (!query || query.length < 2) {
        return res.json([]);
      }

      const teachers = await storage.searchTeachers(query);
      
      // Filter out current user and return minimal info
      const teacherList = teachers
        .filter(t => t.id !== req.user!.id)
        .map(t => ({
          id: t.id,
          username: t.username,
          email: t.email,
          firstName: t.firstName,
          lastName: t.lastName,
        }));

      res.json(teacherList);
    } catch (error) {
      res.status(500).json({ error: "Failed to search teachers" });
    }
  });

  // Pixabay preview endpoint - fetch top results without downloading
  app.get("/api/pixabay/previews", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const word = req.query.word as string;
      const limit = req.query.limit ? parseInt(req.query.limit as string) : 10;

      if (!word) {
        return res.status(400).json({ error: "Word parameter is required" });
      }

      const { PixabayService } = await import("./services/pixabay");
      const pixabayService = new PixabayService();
      const previews = await pixabayService.getImagePreviews(word, limit);
      
      res.json(previews);
    } catch (error) {
      console.error("Error fetching Pixabay previews:", error);
      res.status(500).json({ error: "Failed to fetch image previews" });
    }
  });

  // Guest-friendly Pixabay search - returns preview URLs without authentication or persistence
  // Used by guest users to search for images that will be stored in client-side memory only
  app.get("/api/guest/pixabay-search", async (req, res) => {
    try {
      const word = req.query.word as string;
      const limit = req.query.limit ? parseInt(req.query.limit as string) : 10;

      if (!word) {
        return res.status(400).json({ error: "Word parameter is required" });
      }

      // Basic rate limiting - limit to 10 results for guests
      const safeLimit = Math.min(limit, 10);

      const { PixabayService } = await import("./services/pixabay");
      const pixabayService = new PixabayService();
      const previews = await pixabayService.getImagePreviews(word, safeLimit);
      
      res.json(previews);
    } catch (error) {
      console.error("Error fetching Pixabay previews for guest:", error);
      res.status(500).json({ error: "Failed to fetch image previews" });
    }
  });

  // Select and download a specific Pixabay image (or remove image if imageUrl is null)
  // Configure multer for in-memory file uploads
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: 5 * 1024 * 1024, // 5MB max file size
    },
    fileFilter: (req, file, cb) => {
      // Only allow image files
      const allowedMimeTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp'];
      if (allowedMimeTypes.includes(file.mimetype)) {
        cb(null, true);
      } else {
        cb(new Error('Invalid file type. Only JPEG, PNG, GIF, and WEBP images are allowed.'));
      }
    },
  });

  // Upload custom image for a word
  app.post("/api/word-illustrations/upload", upload.single('image'), async (req, res) => {
    try {
      if (!req.isAuthenticated()) {
        return res.status(401).json({ error: "Authentication required" });
      }

      if (!req.file) {
        return res.status(400).json({ error: "No image file provided" });
      }

      const { word, wordListId } = req.body;

      if (!word) {
        return res.status(400).json({ error: "Word is required" });
      }

      if (!wordListId) {
        return res.status(400).json({ error: "Word list ID is required" });
      }

      // Validate and parse wordListId
      const parsedWordListId = parseInt(wordListId);
      if (isNaN(parsedWordListId)) {
        return res.status(400).json({ error: "Invalid word list ID" });
      }

      // Authorization: Verify user owns or can edit the word list
      const existingList = await storage.getCustomWordList(parsedWordListId);
      if (!existingList) {
        return res.status(404).json({ error: "Word list not found" });
      }

      if (existingList.userId !== req.user!.id) {
        return res.status(403).json({ error: "Access denied" });
      }

      // Upload the file to Object Storage
      const objectStorageService = new ObjectStorageService();
      const imagePath = await objectStorageService.uploadImageBuffer(
        req.file.buffer,
        req.file.mimetype
      );

      console.log(`✓ Uploaded custom image for "${word}" to Object Storage: ${imagePath}`);

      // Save to database with source as 'user'
      const illustration = await storage.createWordIllustration({
        word: word.toLowerCase(),
        wordListId: parsedWordListId,
        imagePath,
        source: 'user',
      });

      res.json(illustration);
    } catch (error) {
      console.error("Error uploading image:", error);
      res.status(500).json({ error: "Failed to upload image" });
    }
  });

  app.post("/api/word-illustrations/select", async (req, res) => {
    try {
      if (!req.isAuthenticated()) {
        return res.status(401).json({ error: "Authentication required" });
      }

      const { word, imageUrl, wordListId } = req.body;

      if (!word) {
        return res.status(400).json({ error: "Word is required" });
      }

      if (!wordListId) {
        return res.status(400).json({ error: "Word list ID is required" });
      }

      // If imageUrl is null, delete the illustration for this word and word list
      if (imageUrl === null) {
        await storage.deleteWordIllustrationForWordList(word, wordListId);
        return res.json({ success: true, message: "Image removed" });
      }

      if (!imageUrl) {
        return res.status(400).json({ error: "imageUrl must be a string or null" });
      }

      // Security: Validate that imageUrl is from Pixabay domain only
      try {
        const url = new URL(imageUrl);
        const allowedDomains = ['pixabay.com', 'cdn.pixabay.com'];
        const isValidDomain = allowedDomains.some(domain => 
          url.hostname === domain || url.hostname.endsWith(`.${domain}`)
        );
        
        if (!isValidDomain || url.protocol !== 'https:') {
          return res.status(400).json({ 
            error: "Invalid image URL - must be HTTPS from pixabay.com" 
          });
        }
      } catch (e) {
        return res.status(400).json({ error: "Invalid URL format" });
      }

      const { PixabayService } = await import("./services/pixabay");
      const pixabayService = new PixabayService();
      
      // Download the selected image
      const imagePath = await pixabayService.downloadImageById(imageUrl, word);

      // Save to database
      const illustration = await storage.createWordIllustration({
        word: word.toLowerCase(),
        wordListId,
        imagePath,
        source: 'pixabay',
      });

      res.json(illustration);
    } catch (error) {
      console.error("Error selecting image:", error);
      res.status(500).json({ error: "Failed to save selected image" });
    }
  });

  app.get("/api/word-illustrations", async (req, res) => {
    try {
      const illustrations = await storage.getAllWordIllustrations();
      res.json(illustrations);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch word illustrations" });
    }
  });

  app.get("/api/word-lists/system/id", async (req, res) => {
    try {
      const systemListId = await storage.getSystemWordListId();
      if (!systemListId) {
        return res.status(404).json({ error: "System word list not found" });
      }
      res.json({ id: systemListId });
    } catch (error) {
      console.error("Error fetching system word list ID:", error);
      res.status(500).json({ error: "Failed to fetch system word list ID" });
    }
  });

  app.get("/api/word-lists/:id/illustrations", async (req, res) => {
    try {
      const wordListId = parseInt(req.params.id);
      if (isNaN(wordListId)) {
        return res.status(400).json({ error: "Invalid word list ID" });
      }

      const illustrations = await storage.getWordIllustrationsForWordList(wordListId);
      res.json(illustrations);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch word illustrations for word list" });
    }
  });

  app.get("/api/word-lists/:id/stats", async (req, res) => {
    try {
      if (!req.isAuthenticated()) {
        return res.status(401).json({ error: "Authentication required" });
      }

      const wordListId = parseInt(req.params.id);
      if (isNaN(wordListId)) {
        return res.status(400).json({ error: "Invalid word list ID" });
      }

      const gameMode = req.query.gameMode as string | undefined;

      let sessions = await storage.getGameSessionsForWordList(wordListId, req.user!.id);
      
      // Filter by game mode if provided
      if (gameMode) {
        sessions = sessions.filter(session => session.gameMode === gameMode);
      }
      
      // Include sessions with attempted words (complete OR partial with activity)
      // This ensures partial sessions from restarts count toward accuracy metrics
      // Check for totalWords > 0 OR any incorrect words recorded (handles edge case where totalWords is 0 but attempts were made)
      sessions = sessions.filter(session => 
        session.isComplete || 
        (session.totalWords && session.totalWords > 0) ||
        (session.incorrectWords && session.incorrectWords.length > 0) ||
        (session.correctWords && session.correctWords > 0)
      );
      
      if (sessions.length === 0) {
        return res.json({ totalAccuracy: null, lastGameAccuracy: null });
      }

      // Calculate total accuracy (weighted by words across all sessions)
      // For each session, compute attempted words as max of totalWords or (correctWords + incorrectWords.length)
      // This handles partial sessions where totalWords might be 0 but there's activity
      const totalCorrectWords = sessions.reduce((sum, session) => sum + (session.correctWords || 0), 0);
      const totalTotalWords = sessions.reduce((sum, session) => {
        const sessionTotal = session.totalWords || 0;
        const sessionActivity = (session.correctWords || 0) + (session.incorrectWords?.length || 0);
        return sum + Math.max(sessionTotal, sessionActivity);
      }, 0);
      const totalAccuracy = totalTotalWords > 0
        ? Math.round((totalCorrectWords / totalTotalWords) * 100)
        : null;

      // Last game accuracy (most recent session)
      const lastSession = sessions[0]; // Already ordered by completedAt/createdAt desc
      const lastSessionTotal = lastSession.totalWords || 0;
      const lastSessionActivity = (lastSession.correctWords || 0) + (lastSession.incorrectWords?.length || 0);
      const lastWordsAttempted = Math.max(lastSessionTotal, lastSessionActivity);
      const lastGameAccuracy = lastWordsAttempted > 0
        ? Math.round(((lastSession.correctWords || 0) / lastWordsAttempted) * 100)
        : null;

      res.json({ totalAccuracy, lastGameAccuracy });
    } catch (error) {
      console.error("Error fetching word list stats:", error);
      res.status(500).json({ error: "Failed to fetch word list statistics" });
    }
  });

  app.get("/api/word-illustrations/:word", async (req, res) => {
    try {
      const word = req.params.word.toLowerCase();
      const wordListId = parseInt(req.query.wordListId as string);
      
      if (!wordListId || isNaN(wordListId)) {
        return res.status(400).json({ error: "Word list ID is required" });
      }

      const illustration = await storage.getWordIllustration(word, wordListId);
      
      if (!illustration) {
        return res.status(404).json({ error: "Illustration not found for this word and word list" });
      }
      
      res.json(illustration);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch word illustration" });
    }
  });

  app.get("/api/illustration-jobs/:jobId", async (req, res) => {
    try {
      const jobId = parseInt(req.params.jobId);
      if (isNaN(jobId)) {
        return res.status(400).json({ error: "Invalid job ID" });
      }

      const jobService = new IllustrationJobService();
      const jobStatus = await jobService.getJobStatus(jobId);
      
      if (!jobStatus) {
        return res.status(404).json({ error: "Job not found" });
      }
      
      res.json(jobStatus);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch job status" });
    }
  });

  app.post("/api/backfill-illustrations", async (req, res) => {
    try {
      if (!req.isAuthenticated()) {
        return res.status(401).json({ error: "Authentication required" });
      }

      const jobService = new IllustrationJobService();
      const jobId = await jobService.createBackfillJob();
      
      res.json({ jobId, message: "Backfill job started" });
    } catch (error: any) {
      console.error("Error starting backfill job:", error);
      res.status(500).json({ error: "Failed to start backfill job", details: error.message });
    }
  });

  // User Groups endpoints
  app.get("/api/user-groups", requirePaidAccount, async (req, res) => {
    try {
      const user = req.user as any;
      const groups = await storage.getUserAccessibleGroups(user.id);
      // Only include password for groups owned by the current user
      // For non-owned groups, include hasPassword flag but strip actual password
      const processedGroups = groups.map((group) => {
        if (group.ownerUserId === user.id) {
          return group; // Return with password for owned groups
        } else {
          const { plaintextPassword, ...groupWithoutPassword } = group;
          return {
            ...groupWithoutPassword,
            hasPassword: !!plaintextPassword, // Boolean flag indicating password exists
          };
        }
      });
      res.json(processedGroups);
    } catch (error) {
      console.error("Error fetching user groups:", error);
      res.status(500).json({ error: "Failed to fetch user groups" });
    }
  });

  app.post("/api/user-groups", requirePaidAccount, async (req, res) => {
    try {
      const user = req.user as any;
      const { insertUserGroupSchema } = await import("@shared/schema");
      
      const groupData = insertUserGroupSchema.parse({
        ...req.body,
        ownerUserId: user.id,
      });
      
      const group = await storage.createUserGroup(groupData);
      res.json(group);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Invalid group data", details: error.errors });
      }
      console.error("Error creating user group:", error);
      res.status(500).json({ error: "Failed to create user group" });
    }
  });

  app.patch("/api/user-groups/:id", requirePaidAccount, async (req, res) => {
    try {
      const user = req.user as any;
      const groupId = parseInt(req.params.id);
      const group = await storage.getUserGroup(groupId);

      if (!group) {
        return res.status(404).json({ error: "Group not found" });
      }

      // Check if user is owner or co-owner
      const isOwner = group.ownerUserId === user.id;
      const isCoOwner = await storage.isGroupCoOwner(groupId, user.id);
      
      if (!isOwner && !isCoOwner) {
        return res.status(403).json({ error: "Only the group owner or co-owners can update the group" });
      }

      const updatedGroup = await storage.updateUserGroup(groupId, req.body);
      res.json(updatedGroup);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Invalid group data", details: error.errors });
      }
      console.error("Error updating user group:", error);
      res.status(500).json({ error: "Failed to update user group" });
    }
  });

  app.delete("/api/user-groups/:id", requirePaidAccount, async (req, res) => {
    try {
      const groupId = parseInt(req.params.id);
      const user = req.user as any;
      
      const group = await storage.getUserGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Group not found" });
      }
      
      // Check if user is owner or co-owner
      const isOwner = group.ownerUserId === user.id;
      const isCoOwner = await storage.isGroupCoOwner(groupId, user.id);
      
      if (!isOwner && !isCoOwner) {
        return res.status(403).json({ error: "Only group owner or co-owners can delete" });
      }

      await storage.deleteUserGroup(groupId);
      res.json({ message: "Group deleted successfully" });
    } catch (error) {
      console.error("Error deleting user group:", error);
      res.status(500).json({ error: "Failed to delete user group" });
    }
  });

  app.get("/api/user-groups/:id/members", requirePaidAccount, async (req, res) => {
    try {
      const groupId = parseInt(req.params.id);
      const members = await storage.getGroupMembers(groupId);
      res.json(members);
    } catch (error) {
      console.error("Error fetching group members:", error);
      res.status(500).json({ error: "Failed to fetch group members" });
    }
  });

  app.post("/api/user-groups/:id/members", requirePaidAccount, async (req, res) => {
    try {
      const groupId = parseInt(req.params.id);
      const { userId } = req.body;
      
      const membership = await storage.addGroupMember(groupId, userId);
      res.json(membership);
    } catch (error) {
      console.error("Error adding group member:", error);
      res.status(500).json({ error: "Failed to add group member" });
    }
  });

  app.delete("/api/user-groups/:id/members/:userId", requirePaidAccount, async (req, res) => {
    try {
      const groupId = parseInt(req.params.id);
      const userId = parseInt(req.params.userId);
      const user = req.user as any;
      
      const group = await storage.getUserGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Group not found" });
      }
      
      // Check if user is owner or co-owner
      const isOwner = group.ownerUserId === user.id;
      const isCoOwner = await storage.isGroupCoOwner(groupId, user.id);
      
      if (!isOwner && !isCoOwner) {
        return res.status(403).json({ error: "Only group owner or co-owners can remove members" });
      }

      await storage.removeGroupMember(groupId, userId);
      res.json({ message: "Member removed successfully" });
    } catch (error) {
      console.error("Error removing group member:", error);
      res.status(500).json({ error: "Failed to remove group member" });
    }
  });

  app.post("/api/user-groups/:id/invite", requirePaidAccount, async (req, res) => {
    try {
      const groupId = parseInt(req.params.id);
      const { userIds } = req.body;
      const currentUser = req.user as any;

      if (isNaN(groupId)) {
        return res.status(400).json({ error: "Invalid group ID" });
      }

      if (!userIds || !Array.isArray(userIds) || userIds.length === 0) {
        return res.status(400).json({ error: "Valid user IDs array is required" });
      }

      const group = await storage.getUserGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Group not found" });
      }

      if (group.ownerUserId !== currentUser.id) {
        return res.status(403).json({ error: "Only group owner can invite members" });
      }

      const results = {
        success: [] as number[],
        errors: [] as { userId: number; error: string }[]
      };

      for (const userId of userIds) {
        const targetUserIdNum = parseInt(String(userId));
        
        if (isNaN(targetUserIdNum)) {
          results.errors.push({ userId, error: "Invalid user ID" });
          continue;
        }

        const targetUser = await storage.getUser(targetUserIdNum);
        if (!targetUser) {
          results.errors.push({ userId: targetUserIdNum, error: "User not found" });
          continue;
        }

        const isAlreadyMember = await storage.isUserGroupMember(targetUserIdNum, groupId);
        if (isAlreadyMember) {
          results.errors.push({ userId: targetUserIdNum, error: "Already a member" });
          continue;
        }

        if (group.ownerUserId === targetUserIdNum) {
          results.errors.push({ userId: targetUserIdNum, error: "User is the owner" });
          continue;
        }

        const existingInvites = await storage.getUserToDoItems(targetUserIdNum);
        const hasPendingInvite = existingInvites.some(
          todo => todo.type === 'group_invite' && todo.groupId === groupId
        );

        if (hasPendingInvite) {
          results.errors.push({ userId: targetUserIdNum, error: "Invite already pending" });
          continue;
        }

        await storage.createToDoItem({
          userId: targetUserIdNum,
          type: 'group_invite',
          message: `${currentUser.username} invited you to join the group "${group.name}"`,
          groupId,
          groupName: group.name,
          requesterUsername: currentUser.username,
          requesterId: currentUser.id,
        });

        results.success.push(targetUserIdNum);
      }

      if (results.success.length === 0) {
        return res.status(400).json({ error: "No invitations were sent", details: results.errors });
      }

      res.status(201).json({ 
        message: `Successfully invited ${results.success.length} user(s)`,
        results
      });
    } catch (error) {
      console.error("Error inviting users to group:", error);
      res.status(500).json({ error: "Failed to send invitations" });
    }
  });

  app.post("/api/user-groups/:id/request-access", requirePaidAccount, async (req, res) => {
    try {
      const groupId = parseInt(req.params.id);
      const currentUser = req.user as any;

      if (isNaN(groupId)) {
        return res.status(400).json({ error: "Invalid group ID" });
      }

      const group = await storage.getUserGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Group not found" });
      }

      // Check if user is already a member
      const isAlreadyMember = await storage.isUserGroupMember(currentUser.id, groupId);
      if (isAlreadyMember) {
        return res.status(400).json({ error: "You are already a member of this group" });
      }

      // Check if user is the owner
      if (group.ownerUserId === currentUser.id) {
        return res.status(400).json({ error: "You are the owner of this group" });
      }

      // Check for existing pending request to prevent duplicates
      const ownerTodos = await storage.getUserToDoItems(group.ownerUserId);
      const hasPendingRequest = ownerTodos.some(
        todo => todo.type === 'join_request' && 
        todo.requesterId === currentUser.id &&
        todo.groupId === groupId
      );

      if (hasPendingRequest) {
        return res.status(400).json({ error: "You already have a pending access request for this group" });
      }

      // Create to-do notification for the group owner (stored as join_request type)
      // Build display name with first/last name if available
      let displayName = currentUser.username;
      if (currentUser.firstName || currentUser.lastName) {
        const fullName = [currentUser.firstName, currentUser.lastName].filter(Boolean).join(' ');
        displayName = `${fullName} (${currentUser.username})`;
      }
      
      await storage.createToDoItem({
        userId: group.ownerUserId,
        type: 'join_request',
        message: `${displayName} requested to join the group "${group.name}"`,
        groupId,
        groupName: group.name,
        requesterUsername: currentUser.username,
        requesterId: currentUser.id,
      });

      res.status(201).json({ message: "Access request sent successfully" });
    } catch (error) {
      console.error("Error requesting group access:", error);
      res.status(500).json({ error: "Failed to send access request" });
    }
  });

  app.post("/api/user-groups/:id/join-with-password", requirePaidAccount, async (req, res) => {
    try {
      const groupId = parseInt(req.params.id);
      const currentUser = req.user as any;
      const { password } = req.body;

      if (isNaN(groupId)) {
        return res.status(400).json({ error: "Invalid group ID" });
      }

      if (!password) {
        return res.status(400).json({ error: "Password is required" });
      }

      const group = await storage.getUserGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Group not found" });
      }

      // Only public groups can be joined with password
      if (!group.isPublic) {
        return res.status(403).json({ error: "Private groups cannot be joined with a password" });
      }

      // Group must have a password set
      if (!group.plaintextPassword) {
        return res.status(400).json({ error: "This group does not have a password set" });
      }

      // Check if user is already a member
      const isAlreadyMember = await storage.isUserGroupMember(currentUser.id, groupId);
      if (isAlreadyMember) {
        return res.status(400).json({ error: "You are already a member of this group" });
      }

      // Check if user is the owner
      if (group.ownerUserId === currentUser.id) {
        return res.status(400).json({ error: "You are the owner of this group" });
      }

      // Validate password (plaintext comparison)
      if (password !== group.plaintextPassword) {
        return res.status(401).json({ error: "Incorrect password" });
      }

      // Add user to group immediately
      await storage.addGroupMember(groupId, currentUser.id);

      res.status(200).json({ message: "Successfully joined the group", groupId });
    } catch (error) {
      console.error("Error joining group with password:", error);
      res.status(500).json({ error: "Failed to join group" });
    }
  });

  app.post("/api/user-groups/:id/accept-invite", requirePaidAccount, async (req, res) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: "Authentication required" });
      }

      const groupId = parseInt(req.params.id);
      const currentUser = req.user as any;

      if (isNaN(groupId)) {
        return res.status(400).json({ error: "Invalid group ID" });
      }

      const group = await storage.getUserGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Group not found" });
      }

      // Verify user has a pending invitation
      const userTodos = await storage.getUserToDoItems(currentUser.id);
      const hasInvite = userTodos.some(
        todo => todo.type === 'group_invite' && 
        todo.groupId === groupId
      );

      if (!hasInvite) {
        return res.status(403).json({ error: "You do not have a pending invitation for this group" });
      }

      // Check if user is already a member
      const isAlreadyMember = await storage.isUserGroupMember(currentUser.id, groupId);
      if (isAlreadyMember) {
        return res.status(400).json({ error: "You are already a member of this group" });
      }

      // Add user to group
      await storage.addGroupMember(groupId, currentUser.id);

      res.status(200).json({ message: "Successfully joined the group", groupId });
    } catch (error) {
      console.error("Error accepting invite:", error);
      res.status(500).json({ error: "Failed to accept invite" });
    }
  });

  app.post("/api/user-groups/:id/approve-request", requirePaidAccount, async (req, res) => {
    try {
      const groupId = parseInt(req.params.id);
      const { userId } = req.body;
      const currentUser = req.user as any;

      if (isNaN(groupId)) {
        return res.status(400).json({ error: "Invalid group ID" });
      }

      if (!userId || isNaN(parseInt(userId))) {
        return res.status(400).json({ error: "Valid user ID is required" });
      }

      const userIdNum = parseInt(userId);

      const group = await storage.getUserGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Group not found" });
      }

      // Only group owner can approve requests
      if (group.ownerUserId !== currentUser.id) {
        return res.status(403).json({ error: "Only group owner can approve requests" });
      }

      // Check if user is already a member — treat as success so notification clears
      const isAlreadyMember = await storage.isUserGroupMember(userIdNum, groupId);
      if (!isAlreadyMember) {
        await storage.addGroupMember(groupId, userIdNum);
      }

      res.status(200).json({ message: isAlreadyMember ? "User is already a member of this group" : "User added to group successfully", groupId });
    } catch (error) {
      console.error("Error approving request:", error);
      res.status(500).json({ error: "Failed to approve request" });
    }
  });

  app.post("/api/user-groups/:id/requests/:requestId/approve", requirePaidAccount, async (req, res) => {
    try {
      const groupId = parseInt(req.params.id);
      const requestId = parseInt(req.params.requestId);
      const currentUser = req.user as any;

      if (isNaN(groupId) || isNaN(requestId)) {
        return res.status(400).json({ error: "Invalid group ID or request ID" });
      }

      const group = await storage.getUserGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Group not found" });
      }

      // Only group owner can approve requests
      if (group.ownerUserId !== currentUser.id) {
        return res.status(403).json({ error: "Only group owner can approve requests" });
      }

      await storage.approveGroupJoinRequest(groupId, requestId);
      res.status(200).json({ message: "Request approved successfully" });
    } catch (error: any) {
      console.error("Error approving request:", error);
      res.status(500).json({ error: error.message || "Failed to approve request" });
    }
  });

  app.delete("/api/user-groups/:id/requests/:requestId", requirePaidAccount, async (req, res) => {
    try {
      const groupId = parseInt(req.params.id);
      const requestId = parseInt(req.params.requestId);
      const currentUser = req.user as any;

      if (isNaN(groupId) || isNaN(requestId)) {
        return res.status(400).json({ error: "Invalid group ID or request ID" });
      }

      const group = await storage.getUserGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Group not found" });
      }

      // Only group owner can deny requests
      if (group.ownerUserId !== currentUser.id) {
        return res.status(403).json({ error: "Only group owner can deny requests" });
      }

      const success = await storage.denyGroupJoinRequest(groupId, requestId);
      if (!success) {
        return res.status(404).json({ error: "Request not found" });
      }

      res.status(200).json({ message: "Request denied successfully" });
    } catch (error) {
      console.error("Error denying request:", error);
      res.status(500).json({ error: "Failed to deny request" });
    }
  });

  app.post("/api/user-groups/:id/leave", requirePaidAccount, async (req, res) => {
    try {
      const groupId = parseInt(req.params.id);
      const currentUser = req.user as any;

      if (isNaN(groupId)) {
        return res.status(400).json({ error: "Invalid group ID" });
      }

      const group = await storage.getUserGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Group not found" });
      }

      // Owner cannot leave their own group
      if (group.ownerUserId === currentUser.id) {
        return res.status(403).json({ error: "Owner cannot leave their own group. Delete the group instead." });
      }

      // Check if user is a member
      const isMember = await storage.isUserGroupMember(currentUser.id, groupId);
      if (!isMember) {
        return res.status(400).json({ error: "You are not a member of this group" });
      }

      // Remove user from group
      await storage.removeGroupMember(groupId, currentUser.id);

      res.status(200).json({ message: "Successfully left the group" });
    } catch (error) {
      console.error("Error leaving group:", error);
      res.status(500).json({ error: "Failed to leave group" });
    }
  });

  // Get co-owners for a user group
  app.get("/api/user-groups/:id/co-owners", requirePaidAccount, async (req, res) => {
    try {
      const groupId = parseInt(req.params.id);
      if (isNaN(groupId)) {
        return res.status(400).json({ error: "Invalid group ID" });
      }

      const group = await storage.getUserGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Group not found" });
      }

      // Only owner or co-owners can view co-owners
      const user = req.user as any;
      const isOwner = group.ownerUserId === user.id;
      const isCoOwner = await storage.isGroupCoOwner(groupId, user.id);
      
      if (!isOwner && !isCoOwner) {
        return res.status(403).json({ error: "Access denied" });
      }

      const coOwners = await storage.getGroupCoOwners(groupId);
      
      // Get user details for each co-owner
      const coOwnersWithDetails = await Promise.all(
        coOwners.map(async (co) => {
          const coOwnerUser = await storage.getUser(co.coOwnerUserId);
          return {
            ...co,
            username: coOwnerUser?.username,
            firstName: coOwnerUser?.firstName,
            lastName: coOwnerUser?.lastName,
          };
        })
      );

      res.json(coOwnersWithDetails);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch co-owners" });
    }
  });

  // Add a co-owner to a user group
  app.post("/api/user-groups/:id/co-owners", requirePaidAccount, async (req, res) => {
    try {
      const user = req.user as any;
      
      // Only teachers can add co-owners
      if (user.role !== "teacher") {
        return res.status(403).json({ error: "Only teachers can add co-owners" });
      }

      const groupId = parseInt(req.params.id);
      if (isNaN(groupId)) {
        return res.status(400).json({ error: "Invalid group ID" });
      }

      const { coOwnerUserId } = req.body;
      if (!coOwnerUserId || typeof coOwnerUserId !== "number") {
        return res.status(400).json({ error: "Co-owner user ID is required" });
      }

      const group = await storage.getUserGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Group not found" });
      }

      // Only owner or existing co-owners can add new co-owners
      const isOwner = group.ownerUserId === user.id;
      const isCoOwner = await storage.isGroupCoOwner(groupId, user.id);
      
      if (!isOwner && !isCoOwner) {
        return res.status(403).json({ error: "Access denied" });
      }

      // Verify the new co-owner is a teacher
      const newCoOwner = await storage.getUser(coOwnerUserId);
      if (!newCoOwner) {
        return res.status(404).json({ error: "User not found" });
      }
      if (newCoOwner.role !== "teacher") {
        return res.status(400).json({ error: "Co-owners must be teachers" });
      }

      // Cannot add owner as co-owner
      if (coOwnerUserId === group.ownerUserId) {
        return res.status(400).json({ error: "Cannot add owner as co-owner" });
      }

      // Check if already a co-owner
      const isAlreadyCoOwner = await storage.isGroupCoOwner(groupId, coOwnerUserId);
      if (isAlreadyCoOwner) {
        return res.status(400).json({ error: "User is already a co-owner" });
      }

      const coOwner = await storage.addGroupCoOwner(groupId, coOwnerUserId);
      res.json(coOwner);
    } catch (error) {
      res.status(500).json({ error: "Failed to add co-owner" });
    }
  });

  // Remove a co-owner from a user group
  app.delete("/api/user-groups/:id/co-owners/:coOwnerUserId", requirePaidAccount, async (req, res) => {
    try {
      const groupId = parseInt(req.params.id);
      const coOwnerUserId = parseInt(req.params.coOwnerUserId);
      
      if (isNaN(groupId) || isNaN(coOwnerUserId)) {
        return res.status(400).json({ error: "Invalid IDs" });
      }

      const group = await storage.getUserGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Group not found" });
      }

      const user = req.user as any;
      
      // Only owner or co-owners can remove co-owners
      const isOwner = group.ownerUserId === user.id;
      const isCoOwner = await storage.isGroupCoOwner(groupId, user.id);
      
      if (!isOwner && !isCoOwner) {
        return res.status(403).json({ error: "Access denied" });
      }

      await storage.removeGroupCoOwner(groupId, coOwnerUserId);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to remove co-owner" });
    }
  });

  // To-Do Items endpoints
  app.get("/api/user-to-dos", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const user = req.user as any;
      const todos = await storage.getUserToDoItems(user.id);
      res.json(todos);
    } catch (error) {
      console.error("Error fetching todos:", error);
      res.status(500).json({ error: "Failed to fetch todos" });
    }
  });

  app.get("/api/user-to-dos/count", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const user = req.user as any;
      const todos = await storage.getUserToDoItems(user.id);
      res.json(todos.length);
    } catch (error) {
      console.error("Error fetching todos count:", error);
      res.status(500).json({ error: "Failed to fetch todos count" });
    }
  });

  // Get pending access requests for the current user (as requester)
  app.get("/api/user-pending-requests", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const user = req.user as any;
      const pendingRequests = await storage.getUserPendingRequests(user.id);
      res.json(pendingRequests);
    } catch (error) {
      console.error("Error fetching pending requests:", error);
      res.status(500).json({ error: "Failed to fetch pending requests" });
    }
  });

  app.post("/api/user-to-dos/:id/complete", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const todoId = parseInt(req.params.id);
      const user = req.user as any;

      if (isNaN(todoId)) {
        return res.status(400).json({ error: "Invalid todo ID" });
      }

      const todo = await storage.getToDoItem(todoId);
      if (!todo) {
        return res.status(404).json({ error: "Todo not found" });
      }

      if (todo.userId !== user.id) {
        return res.status(403).json({ error: "Not authorized to complete this todo" });
      }

      await storage.deleteToDoItem(todoId);
      res.json({ message: "Todo completed" });
    } catch (error) {
      console.error("Error completing todo:", error);
      res.status(500).json({ error: "Failed to complete todo" });
    }
  });

  app.get("/api/todos", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const user = req.user as any;
      const todos = await storage.getUserToDoItems(user.id);
      res.json(todos);
    } catch (error) {
      console.error("Error fetching todos:", error);
      res.status(500).json({ error: "Failed to fetch todos" });
    }
  });

  app.post("/api/todos", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const { insertUserToDoItemSchema } = await import("@shared/schema");
      const todoData = insertUserToDoItemSchema.parse(req.body);
      const todo = await storage.createToDoItem(todoData);
      res.json(todo);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Invalid todo data", details: error.errors });
      }
      console.error("Error creating todo:", error);
      res.status(500).json({ error: "Failed to create todo" });
    }
  });

  app.patch("/api/todos/:id", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const todoId = parseInt(req.params.id);
      const { completed } = req.body;
      
      const todo = await storage.updateToDoItem(todoId, { completed });
      res.json(todo);
    } catch (error) {
      console.error("Error updating todo:", error);
      res.status(500).json({ error: "Failed to update todo" });
    }
  });

  app.delete("/api/todos/:id", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const todoId = parseInt(req.params.id);
      const user = req.user as any;
      
      const todo = await storage.getToDoItem(todoId);
      if (!todo) {
        return res.status(404).json({ error: "Todo not found" });
      }
      
      if (todo.userId !== user.id) {
        return res.status(403).json({ error: "Cannot delete another user's todo" });
      }

      await storage.deleteToDoItem(todoId);
      res.json({ message: "Todo deleted successfully" });
    } catch (error) {
      console.error("Error deleting todo:", error);
      res.status(500).json({ error: "Failed to delete todo" });
    }
  });

  // User search endpoint for invitations
  app.get("/api/users/search", async (req, res) => {
    try {
      if (!req.isAuthenticated()) {
        return res.status(401).json({ error: "Authentication required" });
      }

      const { query } = req.query;
      if (!query || typeof query !== 'string') {
        return res.status(400).json({ error: "Search query required" });
      }

      const users = await storage.searchUsers(query);
      res.json(users);
    } catch (error) {
      console.error("Error searching users:", error);
      res.status(500).json({ error: "Failed to search users" });
    }
  });

  // Teacher Dashboard endpoint
  app.get("/api/teacher/dashboard", async (req, res) => {
    try {
      if (!req.isAuthenticated()) {
        return res.status(401).json({ error: "Authentication required" });
      }

      const user = req.user as any;
      if (user.role !== "teacher") {
        return res.status(403).json({ error: "Teacher access required" });
      }

      console.log(`[Teacher Dashboard] Teacher ID: ${user.id}, Username: ${user.username}`);

      // Get groups owned by this teacher (including co-owned groups)
      const ownedGroups = await storage.getUserOwnedGroups(user.id);
      const coOwnedGroups = await storage.getCoOwnedGroups(user.id);
      const allGroups = [...ownedGroups];
      
      console.log(`[Teacher Dashboard] Owned groups: ${ownedGroups.length}, Co-owned groups: ${coOwnedGroups.length}`);
      
      // Add co-owned groups that aren't already in the list
      for (const group of coOwnedGroups) {
        if (!allGroups.find(g => g.id === group.id)) {
          allGroups.push(group);
        }
      }
      
      console.log(`[Teacher Dashboard] Total groups: ${allGroups.length}, Group IDs: ${allGroups.map(g => g.id).join(', ')}`);
      
      // Get all students from the teacher's groups and track which groups they belong to
      const allStudents: Set<number> = new Set();
      const studentGroupMap: Map<number, number[]> = new Map(); // studentId -> groupIds
      for (const group of allGroups) {
        const members = await storage.getGroupMembers(group.id);
        console.log(`[Teacher Dashboard] Group ${group.id} (${group.name}) has ${members.length} members:`, members.map(m => `${m.username}(${m.id})`).join(', '));
        members.forEach(member => {
          // Note: getGroupMembers returns user objects with 'id', not 'userId'
          if (member.id !== user.id) { // Exclude the teacher
            allStudents.add(member.id);
            if (!studentGroupMap.has(member.id)) {
              studentGroupMap.set(member.id, []);
            }
            studentGroupMap.get(member.id)!.push(group.id);
          }
        });
      }
      
      console.log(`[Teacher Dashboard] Total unique students: ${allStudents.size}, Student IDs: ${Array.from(allStudents).join(', ')}`);
      
      // Get word lists that are shared with the teacher's groups
      // This includes: lists created by teacher + lists shared with their groups
      const teacherWordLists = await storage.getUserWordLists(user.id);
      const groupIds = allGroups.map(g => g.id);
      
      console.log(`[Teacher Dashboard] Teacher's own word lists: ${teacherWordLists.length}`);
      teacherWordLists.forEach(list => console.log(`  - List ID ${list.id}: "${list.name}"`));
      
      // Get all word lists shared with any of the teacher's groups
      const sharedWithGroupsLists = await storage.getWordListsSharedWithGroups(groupIds);
      
      console.log(`[Teacher Dashboard] Word lists shared with teacher's groups: ${sharedWithGroupsLists.length}`);
      sharedWithGroupsLists.forEach(list => console.log(`  - List ID ${list.id}: "${list.name}"`));
      
      // Combine and deduplicate word lists
      const wordListMap = new Map<number, CustomWordList>();
      for (const list of teacherWordLists) {
        wordListMap.set(list.id, list);
      }
      for (const list of sharedWithGroupsLists) {
        if (!wordListMap.has(list.id)) {
          wordListMap.set(list.id, list);
        }
      }
      const wordLists = Array.from(wordListMap.values());
      
      console.log(`[Teacher Dashboard] Combined unique word lists: ${wordLists.length}`);
      wordLists.forEach(list => console.log(`  - List ID ${list.id}: "${list.name}" (created by user ${list.userId})`));
      
      // For each word list, get statistics ONLY for students in the teacher's groups
      const wordListsWithStats = await Promise.all(wordLists.map(async (list) => {
        // Get statistics for each student in the teacher's groups
        const studentStats = await Promise.all(Array.from(allStudents).map(async (studentId) => {
          const studentUser = await storage.getUser(studentId);
          if (!studentUser) return null;

          // Get game sessions for this student on this word list
          const sessions = await storage.getGameSessionsByUserAndList(studentId, list.id);
          
          const totalGames = sessions.length;
          const correctWords = sessions.reduce((sum, s) => sum + (s.correctWords || 0), 0);
          const totalWords = sessions.reduce((sum, s) => sum + (s.totalWords || 0), 0);
          const averageAccuracy = totalWords > 0 ? Math.round((correctWords / totalWords) * 100) : 0;
          
          // Get stars earned for this student on this word list from achievements
          const achievement = await storage.getAchievement(studentId, list.id, "Word List Mastery");
          const starsEarned = achievement?.completedModes?.length || 0;
          
          console.log(`[Teacher Dashboard] Student ${studentUser.username} (${studentId}) on list ${list.id}: ${totalGames} games, ${correctWords}/${totalWords} correct, ${starsEarned} stars`);

          return {
            id: studentUser.id,
            username: studentUser.username,
            firstName: studentUser.firstName,
            lastName: studentUser.lastName,
            totalGames,
            correctWords,
            totalWords,
            averageAccuracy,
            starsEarned,
            groupIds: studentGroupMap.get(studentId) || [],
          };
        }));

        const filteredStudents = studentStats.filter(s => s !== null && s.totalGames > 0);
        console.log(`[Teacher Dashboard] List ${list.id} (${list.name}): ${filteredStudents.length} students with games`);

        return {
          id: list.id,
          name: list.name,
          wordCount: list.words.length,
          students: filteredStudents,
        };
      }));

      // Get group info with member counts
      const groupsWithCounts = await Promise.all(allGroups.map(async (group) => {
        const members = await storage.getGroupMembers(group.id);
        return {
          id: group.id,
          name: group.name,
          memberCount: members.length,
        };
      }));

      res.json({
        wordLists: wordListsWithStats,
        groups: groupsWithCounts,
      });
    } catch (error) {
      console.error("Error fetching teacher dashboard:", error);
      res.status(500).json({ error: "Failed to fetch teacher dashboard" });
    }
  });

  // Head to Head Challenge routes
  app.post("/api/challenges", requirePaidAccount, async (req, res) => {
    try {
      const schema = z.object({
        opponentId: z.number(),
        wordListId: z.number(),
      });

      const { opponentId, wordListId } = schema.parse(req.body);
      const initiatorId = (req.user as any).id;

      // Verify opponent exists
      const opponent = await storage.getUser(opponentId);
      if (!opponent) {
        return res.status(404).json({ error: "Opponent not found" });
      }

      // Verify word list exists
      const wordList = await storage.getCustomWordList(wordListId);
      if (!wordList) {
        return res.status(404).json({ error: "Word list not found" });
      }

      // Create the challenge
      const challenge = await storage.createChallenge({
        initiatorId,
        opponentId,
        wordListId,
        status: "pending",
        starAwarded: false,
      });

      // Create a to-do notification for the opponent
      const initiator = await storage.getUser(initiatorId);
      await storage.createToDoItem({
        userId: opponentId,
        message: `${initiator?.username || 'Someone'} has challenged you to a Head to Head match using the "${wordList.name}" word list!`,
        type: "challenge_invite",
        requesterId: initiatorId,
        requesterUsername: initiator?.username || 'Unknown',
        challengeId: challenge.id,
        completed: false,
      });

      res.json(challenge);
    } catch (error) {
      console.error("Error creating challenge:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Invalid request data", details: error.errors });
      }
      res.status(500).json({ error: "Failed to create challenge" });
    }
  });

  app.get("/api/challenges/pending", requirePaidAccount, async (req, res) => {
    try {
      const userId = (req.user as any).id;
      const challenges = await storage.getUserPendingChallenges(userId);
      
      // Enrich with user and word list info
      const enrichedChallenges = await Promise.all(challenges.map(async (challenge) => {
        const initiator = await storage.getUser(challenge.initiatorId);
        const wordList = await storage.getCustomWordList(challenge.wordListId);
        return {
          ...challenge,
          initiatorUsername: initiator?.username || 'Unknown',
          initiatorFirstName: initiator?.firstName || null,
          initiatorLastName: initiator?.lastName || null,
          initiatorAvatar: initiator?.selectedAvatar || null,
          wordListName: wordList?.name || 'Unknown',
          wordCount: wordList?.words.length || 0,
        };
      }));
      
      res.json(enrichedChallenges);
    } catch (error) {
      console.error("Error fetching pending challenges:", error);
      res.status(500).json({ error: "Failed to fetch pending challenges" });
    }
  });

  app.get("/api/challenges/active", requirePaidAccount, async (req, res) => {
    try {
      const userId = (req.user as any).id;
      const challenges = await storage.getUserActiveChallenges(userId);
      
      // Enrich with user and word list info
      const enrichedChallenges = await Promise.all(challenges.map(async (challenge) => {
        const initiator = await storage.getUser(challenge.initiatorId);
        const opponent = await storage.getUser(challenge.opponentId);
        const wordList = await storage.getCustomWordList(challenge.wordListId);
        return {
          ...challenge,
          initiatorUsername: initiator?.username || 'Unknown',
          initiatorFirstName: initiator?.firstName || null,
          initiatorLastName: initiator?.lastName || null,
          initiatorAvatar: initiator?.selectedAvatar || null,
          opponentUsername: opponent?.username || 'Unknown',
          opponentFirstName: opponent?.firstName || null,
          opponentLastName: opponent?.lastName || null,
          opponentAvatar: opponent?.selectedAvatar || null,
          wordListName: wordList?.name || 'Unknown',
          wordCount: wordList?.words.length || 0,
        };
      }));
      
      res.json(enrichedChallenges);
    } catch (error) {
      console.error("Error fetching active challenges:", error);
      res.status(500).json({ error: "Failed to fetch active challenges" });
    }
  });

  app.get("/api/challenges/completed", requirePaidAccount, async (req, res) => {

    try {
      const userId = (req.user as any).id;
      const challenges = await storage.getUserCompletedChallenges(userId);
      
      // Enrich with user and word list info
      const enrichedChallenges = await Promise.all(challenges.map(async (challenge) => {
        const initiator = await storage.getUser(challenge.initiatorId);
        const opponent = await storage.getUser(challenge.opponentId);
        const winner = challenge.winnerUserId ? await storage.getUser(challenge.winnerUserId) : null;
        const wordList = await storage.getCustomWordList(challenge.wordListId);
        return {
          ...challenge,
          initiatorUsername: initiator?.username || 'Unknown',
          initiatorFirstName: initiator?.firstName || null,
          initiatorLastName: initiator?.lastName || null,
          initiatorAvatar: initiator?.selectedAvatar || null,
          opponentUsername: opponent?.username || 'Unknown',
          opponentFirstName: opponent?.firstName || null,
          opponentLastName: opponent?.lastName || null,
          opponentAvatar: opponent?.selectedAvatar || null,
          winnerUsername: winner?.username || null,
          wordListName: wordList?.name || 'Unknown',
          wordCount: wordList?.words.length || 0,
        };
      }));
      
      res.json(enrichedChallenges);
    } catch (error) {
      console.error("Error fetching completed challenges:", error);
      res.status(500).json({ error: "Failed to fetch completed challenges" });
    }
  });

  app.get("/api/challenges/record", requirePaidAccount, async (req, res) => {
    try {
      const userId = (req.user as any).id;
      const dateFilter = req.query.dateFilter as string;
      const timezone = req.query.timezone as string || "UTC";
      
      // Calculate date range based on filter
      let startDate: Date | undefined;
      let endDate: Date | undefined;
      
      if (dateFilter && dateFilter !== "all") {
        const now = new Date();
        endDate = new Date(now);
        
        if (dateFilter === "today") {
          // Start of today in user's timezone
          const todayStart = new Date(now.toLocaleString("en-US", { timeZone: timezone }));
          todayStart.setHours(0, 0, 0, 0);
          startDate = todayStart;
        } else if (dateFilter === "week") {
          startDate = new Date(now);
          startDate.setDate(startDate.getDate() - 7);
        } else if (dateFilter === "month") {
          startDate = new Date(now);
          startDate.setDate(startDate.getDate() - 30);
        }
      }
      
      const record = await storage.getUserChallengeRecord(userId, startDate, endDate);
      res.json(record);
    } catch (error) {
      console.error("Error fetching challenge record:", error);
      res.status(500).json({ error: "Failed to fetch challenge record" });
    }
  });

  app.get("/api/challenges/:id", requirePaidAccount, async (req, res) => {
    try {
      const challengeId = parseInt(req.params.id);
      const userId = (req.user as any).id;
      
      const challenge = await storage.getChallenge(challengeId);
      if (!challenge) {
        return res.status(404).json({ error: "Challenge not found" });
      }

      // Verify user is part of this challenge
      if (challenge.initiatorId !== userId && challenge.opponentId !== userId) {
        return res.status(403).json({ error: "Access denied" });
      }

      // Enrich with user and word list info
      const initiator = await storage.getUser(challenge.initiatorId);
      const opponent = await storage.getUser(challenge.opponentId);
      const wordList = await storage.getCustomWordList(challenge.wordListId);
      
      res.json({
        ...challenge,
        initiatorUsername: initiator?.username || 'Unknown',
        initiatorFirstName: initiator?.firstName || null,
        initiatorLastName: initiator?.lastName || null,
        opponentUsername: opponent?.username || 'Unknown',
        opponentFirstName: opponent?.firstName || null,
        opponentLastName: opponent?.lastName || null,
        wordListName: wordList?.name || 'Unknown',
        wordCount: wordList?.words.length || 0,
        words: wordList?.words || [],
      });
    } catch (error) {
      console.error("Error fetching challenge:", error);
      res.status(500).json({ error: "Failed to fetch challenge" });
    }
  });

  app.post("/api/challenges/:id/accept", requirePaidAccount, async (req, res) => {
    try {
      const challengeId = parseInt(req.params.id);
      const userId = (req.user as any).id;
      
      const challenge = await storage.getChallenge(challengeId);
      if (!challenge) {
        return res.status(404).json({ error: "Challenge not found" });
      }

      // Verify user is the opponent
      if (challenge.opponentId !== userId) {
        return res.status(403).json({ error: "Only the opponent can accept the challenge" });
      }

      // Verify challenge is pending
      if (challenge.status !== "pending") {
        return res.status(400).json({ error: "Challenge is not pending" });
      }

      // Update challenge status to active
      const updated = await storage.updateChallenge(challengeId, {
        status: "active",
      });

      // Mark the to-do notification as complete
      const todos = await storage.getUserToDoItems(userId);
      const challengeTodo = todos.find(t => t.type === "challenge_invite" && t.groupId === challengeId);
      if (challengeTodo) {
        await storage.updateToDoItem(challengeTodo.id, { completed: true });
      }

      res.json(updated);
    } catch (error) {
      console.error("Error accepting challenge:", error);
      res.status(500).json({ error: "Failed to accept challenge" });
    }
  });

  app.post("/api/challenges/:id/decline", requirePaidAccount, async (req, res) => {

    try {
      const challengeId = parseInt(req.params.id);
      const userId = (req.user as any).id;
      
      const challenge = await storage.getChallenge(challengeId);
      if (!challenge) {
        return res.status(404).json({ error: "Challenge not found" });
      }

      // Verify user is the opponent
      if (challenge.opponentId !== userId) {
        return res.status(403).json({ error: "Only the opponent can decline the challenge" });
      }

      // Verify challenge is pending
      if (challenge.status !== "pending") {
        return res.status(400).json({ error: "Challenge is not pending" });
      }

      // Update challenge status to declined
      const updated = await storage.updateChallenge(challengeId, {
        status: "declined",
      });

      // Mark the to-do notification as complete
      const todos = await storage.getUserToDoItems(userId);
      const challengeTodo = todos.find(t => t.type === "challenge_invite" && t.groupId === challengeId);
      if (challengeTodo) {
        await storage.updateToDoItem(challengeTodo.id, { completed: true });
      }

      res.json(updated);
    } catch (error) {
      console.error("Error declining challenge:", error);
      res.status(500).json({ error: "Failed to decline challenge" });
    }
  });

  // Cancel a pending challenge (initiator only)
  app.post("/api/challenges/:id/cancel", requirePaidAccount, async (req, res) => {
    try {
      const challengeId = parseInt(req.params.id);
      const userId = (req.user as any).id;
      
      const challenge = await storage.getChallenge(challengeId);
      if (!challenge) {
        return res.status(404).json({ error: "Challenge not found" });
      }

      // Verify user is the initiator
      if (challenge.initiatorId !== userId) {
        return res.status(403).json({ error: "Only the initiator can cancel the challenge" });
      }

      // Verify challenge is pending
      if (challenge.status !== "pending") {
        return res.status(400).json({ error: "Challenge is not pending" });
      }

      // Update challenge status to cancelled
      const updated = await storage.updateChallenge(challengeId, {
        status: "cancelled",
      });

      // Mark the opponent's to-do notification as complete
      const opponentTodos = await storage.getUserToDoItems(challenge.opponentId);
      const challengeTodo = opponentTodos.find(t => t.type === "challenge_invite" && (t.challengeId === challengeId || t.groupId === challengeId));
      if (challengeTodo) {
        await storage.updateToDoItem(challengeTodo.id, { completed: true });
      }

      res.json(updated);
    } catch (error) {
      console.error("Error cancelling challenge:", error);
      res.status(500).json({ error: "Failed to cancel challenge" });
    }
  });

  app.post("/api/challenges/:id/submit", requirePaidAccount, async (req, res) => {
    try {
      const challengeId = parseInt(req.params.id);
      const userId = (req.user as any).id;
      
      const schema = z.object({
        score: z.number(),
        time: z.number(),
        correctCount: z.number(),
        incorrectCount: z.number(),
      });

      const { score, time, correctCount, incorrectCount } = schema.parse(req.body);
      
      const challenge = await storage.getChallenge(challengeId);
      if (!challenge) {
        return res.status(404).json({ error: "Challenge not found" });
      }

      // Verify user is part of this challenge
      const isInitiator = challenge.initiatorId === userId;
      const isOpponent = challenge.opponentId === userId;
      
      if (!isInitiator && !isOpponent) {
        return res.status(403).json({ error: "Access denied" });
      }

      // Verify challenge is active or pending (initiator can submit when pending)
      if (challenge.status !== "active" && challenge.status !== "pending") {
        return res.status(400).json({ error: "Challenge is not active" });
      }

      // Prepare updates
      const updates: any = {};
      
      if (isInitiator) {
        // Check if initiator already submitted
        if (challenge.initiatorScore !== null) {
          return res.status(400).json({ error: "You have already submitted your result" });
        }
        updates.initiatorScore = score;
        updates.initiatorTime = time;
        updates.initiatorCorrect = correctCount;
        updates.initiatorIncorrect = incorrectCount;
        updates.initiatorCompletedAt = new Date();
        
        // If challenge was pending, now it's active (waiting for opponent)
        if (challenge.status === "pending") {
          updates.status = "active";
        }
        
        // Notify opponent that it's their turn
        const initiator = await storage.getUser(userId);
        const wordList = await storage.getCustomWordList(challenge.wordListId);
        await storage.createToDoItem({
          userId: challenge.opponentId,
          message: `${initiator?.username || 'Someone'} has completed their Head to Head challenge! It's your turn to play using the "${wordList?.name}" word list.`,
          type: "challenge_invite",
          requesterId: userId,
          requesterUsername: initiator?.username || 'Unknown',
          groupId: challengeId,
          completed: false,
        });
      } else {
        // Check if opponent already submitted
        if (challenge.opponentScore !== null) {
          return res.status(400).json({ error: "You have already submitted your result" });
        }
        updates.opponentScore = score;
        updates.opponentTime = time;
        updates.opponentCorrect = correctCount;
        updates.opponentIncorrect = incorrectCount;
        updates.opponentCompletedAt = new Date();
      }

      // Update the challenge
      let updatedChallenge = await storage.updateChallenge(challengeId, updates);

      // Refetch to check if both players have completed
      updatedChallenge = await storage.getChallenge(challengeId);
      
      let starAwarded = false;
      if (updatedChallenge && 
          updatedChallenge.initiatorScore !== null && 
          updatedChallenge.opponentScore !== null) {
        // Both players completed - determine winner
        const initiatorScore = updatedChallenge.initiatorScore;
        const opponentScore = updatedChallenge.opponentScore;
        
        let winnerUserId: number | null = null;
        if (initiatorScore > opponentScore) {
          winnerUserId = updatedChallenge.initiatorId;
        } else if (opponentScore > initiatorScore) {
          winnerUserId = updatedChallenge.opponentId;
        }
        // If tied, winnerUserId stays null
        
        const finalUpdates: any = {
          status: "completed",
          completedAt: new Date(),
          winnerUserId,
        };
        
        // Award star to winner (only if there is one)
        if (winnerUserId) {
          await storage.incrementUserStars(winnerUserId, 1);
          finalUpdates.starAwarded = true;
          starAwarded = true;
        }
        
        updatedChallenge = await storage.updateChallenge(challengeId, finalUpdates);
        
        // Mark all challenge-related todos as complete for both participants
        const [initiatorTodos, opponentTodos] = await Promise.all([
          storage.getUserToDoItems(updatedChallenge!.initiatorId),
          storage.getUserToDoItems(updatedChallenge!.opponentId),
        ]);
        
        const challengeTodosToComplete = [
          ...initiatorTodos.filter(t => t.type === "challenge_invite" && (t.challengeId === challengeId || t.groupId === challengeId)),
          ...opponentTodos.filter(t => t.type === "challenge_invite" && (t.challengeId === challengeId || t.groupId === challengeId)),
        ];
        
        await Promise.all(challengeTodosToComplete.map(todo => 
          storage.updateToDoItem(todo.id, { completed: true })
        ));
        
        // Create challenge_complete notifications for both participants
        const wordList = await storage.getCustomWordList(updatedChallenge!.wordListId);
        const initiatorUser = await storage.getUser(updatedChallenge!.initiatorId);
        const opponentUser = await storage.getUser(updatedChallenge!.opponentId);
        
        // Determine result messages for each user
        let initiatorMessage: string;
        let opponentMessage: string;
        
        if (winnerUserId === updatedChallenge!.initiatorId) {
          initiatorMessage = `You won your Head to Head challenge against ${opponentUser?.firstName || opponentUser?.username || 'your opponent'}! You earned a star.`;
          opponentMessage = `${initiatorUser?.firstName || initiatorUser?.username || 'Your opponent'} won the Head to Head challenge. Better luck next time!`;
        } else if (winnerUserId === updatedChallenge!.opponentId) {
          initiatorMessage = `${opponentUser?.firstName || opponentUser?.username || 'Your opponent'} won the Head to Head challenge. Better luck next time!`;
          opponentMessage = `You won your Head to Head challenge against ${initiatorUser?.firstName || initiatorUser?.username || 'your opponent'}! You earned a star.`;
        } else {
          // Tie
          initiatorMessage = `Your Head to Head challenge against ${opponentUser?.firstName || opponentUser?.username || 'your opponent'} ended in a tie!`;
          opponentMessage = `Your Head to Head challenge against ${initiatorUser?.firstName || initiatorUser?.username || 'your opponent'} ended in a tie!`;
        }
        
        // Create notifications for both participants
        await Promise.all([
          storage.createToDoItem({
            userId: updatedChallenge!.initiatorId,
            message: initiatorMessage,
            type: "challenge_complete",
            requesterId: updatedChallenge!.opponentId,
            requesterUsername: opponentUser?.username || 'Unknown',
            groupId: challengeId,
            completed: false,
          }),
          storage.createToDoItem({
            userId: updatedChallenge!.opponentId,
            message: opponentMessage,
            type: "challenge_complete",
            requesterId: updatedChallenge!.initiatorId,
            requesterUsername: initiatorUser?.username || 'Unknown',
            groupId: challengeId,
            completed: false,
          }),
        ]);
      }

      // Fetch user names to include in response
      const [initiatorUser, opponentUser] = await Promise.all([
        storage.getUser(updatedChallenge!.initiatorId),
        storage.getUser(updatedChallenge!.opponentId),
      ]);

      // Return enriched challenge data with user names
      res.json({
        ...updatedChallenge,
        initiatorFirstName: initiatorUser?.firstName || null,
        initiatorLastName: initiatorUser?.lastName || null,
        initiatorUsername: initiatorUser?.username || "Unknown",
        opponentFirstName: opponentUser?.firstName || null,
        opponentLastName: opponentUser?.lastName || null,
        opponentUsername: opponentUser?.username || "Unknown",
        starAwarded,
      });
    } catch (error) {
      console.error("Error submitting challenge result:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Invalid request data", details: error.errors });
      }
      res.status(500).json({ error: "Failed to submit challenge result" });
    }
  });

  app.post("/api/flagged-words", async (req, res) => {
    try {
      const user = req.user as any;
      const { wordText, gameMode, flaggedContentTypes, comments } = req.body;
      
      // Look up the actual word ID from the word text
      if (!wordText || typeof wordText !== 'string') {
        return res.status(400).json({ error: "wordText is required" });
      }
      
      const word = await storage.getWordByText(wordText.toLowerCase().trim());
      if (!word) {
        return res.status(404).json({ error: "Word not found in database" });
      }
      
      // Build the data with the correct wordId
      const dataWithCorrectId = {
        wordId: word.id,
        userId: user?.id || null,
        gameMode,
        flaggedContentTypes,
        comments,
      };
      
      const validatedData = insertFlaggedWordSchema.parse(dataWithCorrectId);
      
      const flaggedWord = await storage.createFlaggedWord(validatedData);
      
      // Send notifications to admins (async, don't wait)
      (async () => {
        try {
          // Send email notifications
          const { sendFlaggedContentNotification } = await import('./services/emailService');
          const adminEmails = await storage.getAdminEmails();
          if (adminEmails.length > 0) {
            await sendFlaggedContentNotification(
              adminEmails,
              word.word,
              validatedData.flaggedContentTypes,
              validatedData.gameMode,
              validatedData.comments || null
            );
            console.log(`Sent flagged content email notification to ${adminEmails.length} admin(s)`);
          }
          
          // Create in-app notifications for all admins
          const adminUserIds = await storage.getAdminUserIds();
          const contentTypes = validatedData.flaggedContentTypes.join(', ');
          for (const adminId of adminUserIds) {
            await storage.createToDoItem({
              userId: adminId,
              message: `Flagged content: "${word.word}" (${contentTypes}) needs review`,
              type: 'flagged_content',
              completed: false,
              metadata: JSON.stringify({ word: word.word, wordId: word.id }),
            });
          }
          console.log(`Created in-app notifications for ${adminUserIds.length} admin(s)`);
        } catch (notificationError) {
          console.error("Failed to send flagged content notification:", notificationError);
        }
      })();
      
      res.status(201).json(flaggedWord);
    } catch (error) {
      console.error("Error creating flagged word report:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Invalid request data", details: error.errors });
      }
      res.status(500).json({ error: "Failed to submit report" });
    }
  });

  // Admin: Get all flagged words with reporter details
  app.get("/api/admin/flagged-words", async (req, res) => {
    try {
      const user = req.user as any;
      if (!user || user.role !== "admin") {
        return res.status(403).json({ error: "Admin access required" });
      }
      const flaggedWords = await storage.getAllFlaggedWords();
      
      // Enrich with reporter user details
      const enrichedFlaggedWords = await Promise.all(
        flaggedWords.map(async (fw) => {
          if (fw.userId) {
            const reporter = await storage.getUser(fw.userId);
            if (reporter) {
              return {
                ...fw,
                reporterName: [reporter.firstName, reporter.lastName].filter(Boolean).join(' ') || null,
                reporterEmail: reporter.email || null,
              };
            }
          }
          return { ...fw, reporterName: null, reporterEmail: null };
        })
      );
      
      res.json(enrichedFlaggedWords);
    } catch (error) {
      console.error("Error fetching flagged words:", error);
      res.status(500).json({ error: "Failed to fetch flagged words" });
    }
  });

  // Admin: Dismiss a flagged word report
  app.delete("/api/admin/flagged-words/:id", async (req, res) => {
    try {
      const user = req.user as any;
      if (!user || user.role !== "admin") {
        return res.status(403).json({ error: "Admin access required" });
      }
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        return res.status(400).json({ error: "Invalid ID" });
      }
      
      // Get the flagged word info before deleting (to find the word text)
      const flaggedWords = await storage.getAllFlaggedWords();
      const flaggedWord = flaggedWords.find(fw => fw.id === id);
      
      const deleted = await storage.deleteFlaggedWord(id);
      if (!deleted) {
        return res.status(404).json({ error: "Flagged word not found" });
      }
      
      // Also delete related in-app notifications for all admins
      if (flaggedWord) {
        const deletedNotifications = await storage.deleteFlaggedContentToDos(flaggedWord.word);
        console.log(`Deleted ${deletedNotifications} flagged content notification(s) for word "${flaggedWord.word}"`);
      }
      
      res.json({ success: true });
    } catch (error) {
      console.error("Error dismissing flagged word:", error);
      res.status(500).json({ error: "Failed to dismiss report" });
    }
  });

  // ==================== ADMIN ENDPOINTS ====================
  // These endpoints are not protected - admin authentication will be added later
  
  // Import dictionary validation for bulk word loading
  const { validateWords, clearCacheForWords, clearValidationCache } = await import('./services/dictionaryValidation');
  const { validateWords: validateProfanity } = await import('./contentModeration');
  
  // Admin: Bulk load words from TXT/CSV file
  app.post("/api/admin/words/bulk", async (req, res) => {
    try {
      const { words: wordsArray, overwrite = false } = req.body;
      
      if (!Array.isArray(wordsArray)) {
        return res.status(400).json({ error: "Words must be an array" });
      }
      
      if (wordsArray.length > 2000) {
        return res.status(400).json({ error: "Maximum 2000 words allowed per upload" });
      }
      
      // Normalize words
      const normalizedWords = wordsArray
        .map((w: string) => w.toLowerCase().trim())
        .filter((w: string) => w.length > 0);
      
      // Check for inappropriate words first (profanity filter)
      const profanityCheck = validateProfanity(normalizedWords);
      const inappropriateWords = new Set(profanityCheck.inappropriateWords.map(w => w.toLowerCase()));
      
      // Filter out inappropriate words
      const cleanWords = normalizedWords.filter((w: string) => !inappropriateWords.has(w));
      
      // Check which words already exist (duplicates)
      const duplicateWords = new Set<string>();
      const overwrittenWords: string[] = [];
      
      for (const word of cleanWords) {
        const existing = await storage.getWordByText(word);
        if (existing) {
          if (overwrite) {
            // Delete the existing word so it can be re-added with fresh metadata
            await storage.deleteWord(existing.id);
            overwrittenWords.push(word);
          } else {
            duplicateWords.add(word);
          }
        }
      }
      
      // Clear validation cache for overwritten words so they get re-validated and re-saved
      if (overwrittenWords.length > 0) {
        clearCacheForWords(overwrittenWords);
      }
      
      // Filter to only new words (or all clean words if overwriting)
      const newWords = overwrite 
        ? cleanWords 
        : cleanWords.filter((w: string) => !duplicateWords.has(w));
      
      if (newWords.length === 0) {
        return res.json({
          totalProcessed: normalizedWords.length,
          newWordsAdded: 0,
          overwritten: 0,
          duplicates: duplicateWords.size,
          invalidWords: 0,
          inappropriateWords: inappropriateWords.size,
          skippedWords: 0,
          details: {
            duplicates: Array.from(duplicateWords),
            inappropriate: Array.from(inappropriateWords),
            invalid: [],
            skipped: [],
            overwritten: [],
          },
        });
      }
      
      // Validate new words with MW dictionary (this also stores metadata)
      const validationResult = await validateWords(newWords, storage, overwrite);
      
      res.json({
        totalProcessed: normalizedWords.length,
        newWordsAdded: validationResult.valid.length,
        overwritten: overwrittenWords.length,
        duplicates: duplicateWords.size,
        invalidWords: validationResult.invalid.length,
        inappropriateWords: inappropriateWords.size,
        skippedWords: validationResult.skipped.length,
        details: {
          valid: validationResult.valid,
          duplicates: Array.from(duplicateWords),
          inappropriate: Array.from(inappropriateWords),
          invalid: validationResult.invalid,
          skipped: validationResult.skipped,
          overwritten: overwrittenWords,
        },
      });
    } catch (error) {
      console.error("Error bulk loading words:", error);
      res.status(500).json({ error: "Failed to bulk load words" });
    }
  });
  
  // Admin: Get usage metrics
  app.get("/api/admin/usage", async (req, res) => {
    try {
      const range = (req.query.range as 'today' | 'week' | 'month' | 'all') || 'all';
      const metrics = await storage.getUsageMetrics(range);
      res.json(metrics);
    } catch (error) {
      console.error("Error fetching usage metrics:", error);
      res.status(500).json({ error: "Failed to fetch usage metrics" });
    }
  });
  
  // Admin: Search words
  app.get("/api/admin/words/search", async (req, res) => {
    try {
      const query = (req.query.q as string) || '';
      const limit = parseInt(req.query.limit as string) || 50;
      
      if (!query) {
        return res.json([]);
      }
      
      const words = await storage.searchWords(query, limit);
      res.json(words);
    } catch (error) {
      console.error("Error searching words:", error);
      res.status(500).json({ error: "Failed to search words" });
    }
  });
  
  // Admin: Get all words
  app.get("/api/admin/words", async (req, res) => {
    try {
      const words = await storage.getAllWords();
      res.json(words);
    } catch (error) {
      console.error("Error fetching all words:", error);
      res.status(500).json({ error: "Failed to fetch words" });
    }
  });
  
  // Admin: Start bulk metadata refresh from the configured dictionary provider
  app.post("/api/admin/words/refresh-metadata", async (req, res) => {
    if (!req.user || req.user.role !== "admin") {
      return res.status(403).json({ error: "Admin access required" });
    }

    // Check DB for an already-running job
    const existing = await getLatestRefreshJob();
    if (existing?.status === 'running') {
      return res.status(409).json({ error: "Refresh already in progress" });
    }

    try {
      // Optional cutoff: skip words whose updatedAt >= this timestamp.
      // Words with updatedAt IS NULL are always included (never been refreshed).
      const { skipIfUpdatedAfter: rawCutoff } = req.body as { skipIfUpdatedAfter?: string };
      const cutoffDate: Date | null = rawCutoff ? new Date(rawCutoff) : null;
      if (cutoffDate && isNaN(cutoffDate.getTime())) {
        return res.status(400).json({ error: "Invalid skipIfUpdatedAfter date" });
      }

      const allWords = await storage.getAllWords();

      // Snapshot the highest word ID right now — words added after this point
      // don't need refreshing (they'll have fresh metadata from their own validation).
      const maxWordId = allWords.reduce((max, w) => Math.max(max, w.id), 0);

      const eligibleWords = allWords.filter(w => {
        if (w.id > maxWordId) return false;              // added after snapshot (shouldn't happen here)
        if (!cutoffDate) return true;                    // no cutoff → include all
        if (!w.updatedAt) return true;                   // never refreshed → always include
        return w.updatedAt < cutoffDate;                 // only include words last updated before cutoff
      });

      // Insert a new job row — this becomes the source of truth
      const inserted = await db.execute(sql`
        INSERT INTO metadata_refresh_jobs
          (status, total, processed, valid, invalid, skipped, max_word_id, skip_if_updated_after, started_at, updated_at)
        VALUES ('running', ${eligibleWords.length}, 0, 0, 0, 0, ${maxWordId}, ${cutoffDate ? cutoffDate.toISOString() : null}, NOW(), NOW())
        RETURNING id
      `);
      const jobId = (inserted.rows[0] as { id: number }).id;

      // Respond immediately so the client can start polling
      res.json({ message: "Refresh started", total: eligibleWords.length, jobId, maxWordId, skipIfUpdatedAfter: cutoffDate?.toISOString() ?? null });

      // Process in background — paced to stay safely under the 1 000 req/hour limit:
      // 5 concurrent words → 20-second pause → ~900 words/hour
      (async () => {
        try {
          // Clear the in-memory validation cache so stale "invalid" results from
          // earlier in the session never short-circuit a fresh API lookup.
          clearValidationCache();

          const BATCH_SIZE = 5;      // matches MAX_CONCURRENT in validateWordsInBatches
          const BATCH_DELAY_MS = 20000; // 20 s between batches → 5/20s = 15/min = 900/hr
          let processed = 0, valid = 0, invalid = 0, skipped = 0;
          const notFoundWords: string[] = [];

          for (let i = 0; i < eligibleWords.length; i += BATCH_SIZE) {
            const batchWords = eligibleWords.slice(i, i + BATCH_SIZE);
            const batch = batchWords.map(w => w.word);
            const result = await validateWords(batch, storage, true);
            processed += batch.length;
            valid     += result.valid.length;
            invalid   += result.invalid.length;
            skipped   += result.skipped.length;
            notFoundWords.push(...result.invalid);
            const lastWordId = batchWords[batchWords.length - 1].id;

            // Write progress, last processed word ID, and current not-found list to DB after every batch.
            // Saving the list per-batch means an interrupted job preserves everything collected so far.
            await updateRefreshJob(jobId, {
              processed, valid, invalid, skipped,
              lastProcessedWordId: lastWordId,
              notFoundWordsJson: JSON.stringify(notFoundWords.sort()),
            });

            // Rate-limit pause (skip after final batch)
            if (i + BATCH_SIZE < eligibleWords.length) {
              await new Promise(resolve => setTimeout(resolve, BATCH_DELAY_MS));
            }
          }

          await updateRefreshJob(jobId, {
            status: 'completed',
            processed, valid, invalid, skipped,
            notFoundWordsJson: JSON.stringify(notFoundWords.sort()),
            completedAt: new Date().toISOString(),
          });
          console.log(`[metadata-refresh] Done — valid: ${valid}, invalid: ${invalid}, skipped: ${skipped}`);
        } catch (err) {
          await updateRefreshJob(jobId, { status: 'failed', error: String(err) });
          console.error('[metadata-refresh] Failed:', err);
        }
      })();
    } catch (err) {
      console.error('Error starting metadata refresh:', err);
      res.status(500).json({ error: "Failed to start refresh" });
    }
  });

  // Admin: Poll metadata refresh job status (reads from DB — survives server restarts)
  app.get("/api/admin/words/refresh-metadata/status", async (req, res) => {
    if (!req.user || req.user.role !== "admin") {
      return res.status(403).json({ error: "Admin access required" });
    }
    const job = await getLatestRefreshJob();
    if (!job) return res.json({ status: 'idle', total: 0, processed: 0, valid: 0, invalid: 0, skipped: 0 });
    const { notFoundWordsJson, ...rest } = job;
    res.json({
      ...rest,
      notFoundWords: notFoundWordsJson ? JSON.parse(notFoundWordsJson) : [],
    });
  });

  // Admin: Continue an interrupted (or failed) refresh job from where it left off
  app.post("/api/admin/words/refresh-metadata/continue", async (req, res) => {
    if (!req.user || req.user.role !== "admin") {
      return res.status(403).json({ error: "Admin access required" });
    }

    const existing = await getLatestRefreshJob();
    if (!existing) return res.status(404).json({ error: "No job to continue" });
    if (existing.status === 'running') return res.status(409).json({ error: "A refresh is already in progress" });
    if (existing.status !== 'interrupted' && existing.status !== 'failed') {
      return res.status(400).json({ error: "Only interrupted or failed jobs can be continued" });
    }

    try {
      const { maxWordId, skipIfUpdatedAfter: rawCutoff, lastProcessedWordId, processed: prevProcessed,
              valid: prevValid, invalid: prevInvalid, skipped: prevSkipped } = existing;

      const cutoffDate: Date | null = rawCutoff ? new Date(rawCutoff) : null;

      const allWords = await storage.getAllWords();

      // Rebuild the same eligible set as the original job
      const eligibleWords = allWords.filter(w => {
        if (maxWordId && w.id > maxWordId) return false;
        if (!cutoffDate) return true;
        if (!w.updatedAt) return true;
        return w.updatedAt < cutoffDate;
      });

      // Skip words that were already processed — find the position of lastProcessedWordId
      // The eligible list is sorted by word text (same as getAllWords order).
      let startIndex = 0;
      if (lastProcessedWordId) {
        const lastIdx = eligibleWords.findIndex(w => w.id === lastProcessedWordId);
        if (lastIdx !== -1) startIndex = lastIdx + 1;
      }

      const remainingWords = eligibleWords.slice(startIndex);

      // Reactivate the existing job row — reset status to 'running', keep cumulative counts
      await db.execute(sql`
        UPDATE metadata_refresh_jobs
        SET status = 'running', error = NULL, updated_at = NOW()
        WHERE id = ${existing.id}
      `);

      res.json({
        message: "Refresh continued",
        remaining: remainingWords.length,
        alreadyProcessed: prevProcessed,
        jobId: existing.id,
      });

      // Process remaining words in background, accumulating onto the prior counts
      (async () => {
        try {
          // Clear stale cache entries so every word gets a fresh API lookup
          clearValidationCache();

          const BATCH_SIZE = 5;
          const BATCH_DELAY_MS = 20000;
          let processed = prevProcessed ?? 0;
          let valid     = prevValid    ?? 0;
          let invalid   = prevInvalid  ?? 0;
          let skipped   = prevSkipped  ?? 0;
          // Carry forward not-found words from the interrupted run (if any were saved)
          const notFoundWords: string[] = existing.notFoundWordsJson
            ? JSON.parse(existing.notFoundWordsJson)
            : [];

          for (let i = 0; i < remainingWords.length; i += BATCH_SIZE) {
            const batchWords = remainingWords.slice(i, i + BATCH_SIZE);
            const batch = batchWords.map(w => w.word);
            const result = await validateWords(batch, storage, true);
            processed += batch.length;
            valid     += result.valid.length;
            invalid   += result.invalid.length;
            skipped   += result.skipped.length;
            notFoundWords.push(...result.invalid);
            const lastWordId = batchWords[batchWords.length - 1].id;

            await updateRefreshJob(existing.id, {
              processed, valid, invalid, skipped,
              lastProcessedWordId: lastWordId,
              notFoundWordsJson: JSON.stringify(notFoundWords.sort()),
            });

            if (i + BATCH_SIZE < remainingWords.length) {
              await new Promise(resolve => setTimeout(resolve, BATCH_DELAY_MS));
            }
          }

          await updateRefreshJob(existing.id, {
            status: 'completed',
            processed, valid, invalid, skipped,
            notFoundWordsJson: JSON.stringify(notFoundWords.sort()),
            completedAt: new Date().toISOString(),
          });
          console.log(`[metadata-refresh] Continue done — valid: ${valid}, invalid: ${invalid}, skipped: ${skipped}`);
        } catch (err) {
          await updateRefreshJob(existing.id, { status: 'failed', error: String(err) });
          console.error('[metadata-refresh] Continue failed:', err);
        }
      })();
    } catch (err) {
      console.error('Error continuing metadata refresh:', err);
      res.status(500).json({ error: "Failed to continue refresh" });
    }
  });

  // Admin: Return the currently configured dictionary source
  app.get("/api/admin/dictionary-source", async (req, res) => {
    if (!req.user || req.user.role !== "admin") {
      return res.status(403).json({ error: "Admin access required" });
    }
    const { DICTIONARY_SOURCE } = await import('./services/dictionaryConfig');
    res.json({ source: DICTIONARY_SOURCE });
  });

  // Admin: Update word metadata
  app.patch("/api/admin/words/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        return res.status(400).json({ error: "Invalid word ID" });
      }
      
      const { definition, sentenceExample, wordOrigin, partOfSpeech } = req.body;
      
      const updates: Partial<{ definition: string | null; sentenceExample: string | null; wordOrigin: string | null; partOfSpeech: string | null }> = {};
      
      if (definition !== undefined) updates.definition = definition;
      if (sentenceExample !== undefined) updates.sentenceExample = sentenceExample;
      if (wordOrigin !== undefined) updates.wordOrigin = wordOrigin;
      if (partOfSpeech !== undefined) updates.partOfSpeech = partOfSpeech;
      
      // Pass the user ID for admin edits (manual updates)
      const userId = req.user?.id;
      const updated = await storage.updateWord(id, updates, userId);
      
      if (!updated) {
        return res.status(404).json({ error: "Word not found" });
      }
      
      res.json(updated);
    } catch (error) {
      console.error("Error updating word:", error);
      res.status(500).json({ error: "Failed to update word" });
    }
  });
  
  // Admin: Get all users with metrics
  app.get("/api/admin/users", async (req, res) => {
    if (!req.user || req.user.role !== "admin") {
      return res.status(403).json({ error: "Admin access required" });
    }
    try {
      const users = await storage.getAllUsersWithMetrics();
      res.json(users);
    } catch (error) {
      console.error("Error fetching users:", error);
      res.status(500).json({ error: "Failed to fetch users" });
    }
  });
  
  // Admin: Manually activate a family subscription (e.g. payment verified outside the app)
  app.post("/api/admin/users/:id/activate-subscription", async (req, res) => {
    if (!req.user || req.user.role !== "admin") {
      return res.status(403).json({ error: "Admin access required" });
    }
    try {
      const userId = parseInt(req.params.id);
      const { planType } = req.body; // "monthly" | "annual"
      const family = await storage.getFamilyAccountByParentId(userId);
      if (!family) return res.status(404).json({ error: "Family account not found for this user" });
      const expiresAt = new Date();
      if (planType === "annual") {
        expiresAt.setFullYear(expiresAt.getFullYear() + 1);
      } else {
        expiresAt.setMonth(expiresAt.getMonth() + 1);
      }
      await storage.updateFamilyAccount(family.id, {
        vpcStatus: "verified",
        subscriptionExpiresAt: expiresAt,
      });
      res.json({ success: true, expiresAt });
    } catch (err: any) {
      console.error("Error manually activating subscription:", err);
      res.status(500).json({ error: "Failed to activate subscription" });
    }
  });

  // Admin: Delete user and all associated data
  // Query param: deleteFamily=true to delete entire family group
  app.delete("/api/admin/users/:id", async (req, res) => {
    if (!req.user || req.user.role !== "admin") {
      return res.status(403).json({ error: "Admin access required" });
    }
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        return res.status(400).json({ error: "Invalid user ID" });
      }
      
      if (id === req.user.id) {
        return res.status(400).json({ error: "Cannot delete your own account" });
      }
      
      const userToDelete = await storage.getUser(id);
      if (!userToDelete) {
        return res.status(404).json({ error: "User not found" });
      }
      
      if (userToDelete.username === DEFAULT_ADMIN.username) {
        return res.status(400).json({ error: "Cannot delete the default admin account" });
      }
      
      const deleteFamily = req.query.deleteFamily === 'true';
      
      if (deleteFamily) {
        const familyMember = await storage.getFamilyMemberByUserId(id);
        if (familyMember && familyMember.familyId) {
          const familyMembers = await storage.getFamilyMembers(familyMember.familyId);
          const deletedUsers: { username: string; firstName?: string | null; lastName?: string | null }[] = [];
          
          const parentMember = familyMembers.find(m => m.role === 'parent');
          const parentEmail = parentMember?.user?.email;
          const parentUsername = parentMember?.user?.username || 'User';
          
          for (const member of familyMembers) {
            if (member.userId !== req.user.id) {
              deletedUsers.push({
                username: member.user.username,
                firstName: member.user.firstName,
                lastName: member.user.lastName,
              });
              await storage.deleteUserAndAllData(member.userId);
            }
          }
          // The family container and parent⇄child links are preserved (see
          // deleteUserAndAllData) so members stay linked to their parent.

          if (parentEmail) {
            try {
              await sendAccountDeletionEmail(parentEmail, parentUsername, deletedUsers, true, 'family');
            } catch (emailError) {
              console.error("Failed to send deletion confirmation email:", emailError);
            }
          }
          
          return res.json({ success: true, message: `Family deactivated: ${deletedUsers.length} member(s) deactivated. Family links, payment and legal records preserved.` });
        }
      }
      
      const familyMember = await storage.getFamilyMemberByUserId(id);
      let notificationEmail: string | null = null;
      let notificationUsername = 'User';
      let groupType: 'family' | 'school' | 'individual' = 'individual';
      
      if (familyMember && familyMember.familyId) {
        const familyMembers = await storage.getFamilyMembers(familyMember.familyId);
        const parentMember = familyMembers.find(m => m.role === 'parent');
        if (parentMember?.user?.email) {
          notificationEmail = parentMember.user.email;
          notificationUsername = parentMember.user.username;
          groupType = 'family';
        }
      } else if (userToDelete.accountType === 'school' && userToDelete.email) {
        notificationEmail = userToDelete.email;
        notificationUsername = userToDelete.username;
        groupType = 'school';
      } else if (userToDelete.email) {
        notificationEmail = userToDelete.email;
        notificationUsername = userToDelete.username;
      }
      
      const deleted = await storage.deleteUserAndAllData(id);
      if (!deleted) {
        return res.status(404).json({ error: "User not found" });
      }
      
      if (notificationEmail) {
        try {
          await sendAccountDeletionEmail(
            notificationEmail,
            notificationUsername,
            [{ username: userToDelete.username, firstName: userToDelete.firstName, lastName: userToDelete.lastName }],
            false,
            groupType
          );
        } catch (emailError) {
          console.error("Failed to send deletion confirmation email:", emailError);
        }
      }
      
      res.json({ success: true, message: "User account deactivated. Gameplay data removed. Payment and legal records preserved." });
    } catch (error) {
      console.error("Error deleting user:", error);
      res.status(500).json({ error: "Failed to delete user" });
    }
  });

  // Self-service account deletion (required by App Store Guideline 5.1.1(v)).
  // A logged-in, non-guest user can permanently delete their own account from
  // inside the app. A family parent deletes their entire family (every child
  // account included). Deleting the parent cancels any active Stripe
  // subscription (see deleteUserAndAllData) so billing stops. Apple IAP
  // subscriptions can't be cancelled server-side, so the UI still tells native
  // users to cancel an active App Store subscription in iOS Settings.
  app.delete("/api/account", requireAuthAndRejectLegacyGuest, async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ error: "Not authenticated" });
    }
    try {
      const userId = req.user.id;
      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "Account not found" });
      }
      if (user.role === "admin") {
        return res.status(400).json({ error: "Admin accounts cannot be deleted from here." });
      }

      const deletedUsers: { username: string; firstName?: string | null; lastName?: string | null }[] = [];
      let notificationEmail: string | null = user.email ?? null;
      let notificationUsername = user.username;
      let isEntireGroup = false;
      let groupType: "family" | "school" | "individual" =
        (user.accountType === "school" || user.accountType === "school_admin") ? "school" : "individual";

      const familyMember = await storage.getFamilyMemberByUserId(userId);
      if (familyMember && familyMember.familyId) {
        groupType = "family";
        const familyMembers = await storage.getFamilyMembers(familyMember.familyId);
        const parentMember = familyMembers.find((m) => m.role === "parent");
        const isParent = parentMember?.userId === userId;

        if (isParent) {
          // Deleting the parent deactivates the whole family. The family
          // container (family_accounts) and the parent⇄child links
          // (family_members) are preserved — see deleteUserAndAllData — so the
          // deactivated child accounts stay linked to their parent account.
          isEntireGroup = true;
          notificationEmail = parentMember?.user?.email ?? notificationEmail;
          notificationUsername = parentMember?.user?.username ?? notificationUsername;
          for (const member of familyMembers) {
            if (member.userId !== userId) {
              deletedUsers.push({
                username: member.user.username,
                firstName: member.user.firstName,
                lastName: member.user.lastName,
              });
              await storage.deleteUserAndAllData(member.userId);
            }
          }
        }
      }

      deletedUsers.push({ username: user.username, firstName: user.firstName, lastName: user.lastName });

      const deleted = await storage.deleteUserAndAllData(userId);
      if (!deleted) {
        return res.status(500).json({ error: "Failed to delete account" });
      }

      if (notificationEmail) {
        try {
          await sendAccountDeletionEmail(notificationEmail, notificationUsername, deletedUsers, isEntireGroup, groupType);
        } catch (emailError) {
          console.error("Failed to send account deletion email:", emailError);
        }
      }

      // Destroy the session so the now-deleted user is signed out everywhere.
      req.logout((err: any) => {
        if (err) {
          console.error("Logout after self-deletion failed:", err);
        }
        res.json({ success: true });
      });
    } catch (error) {
      console.error("Error deleting own account:", error);
      res.status(500).json({ error: "Failed to delete account" });
    }
  });

  // Create admin account
  app.post("/api/admin/create-admin", async (req, res) => {
    if (!req.user || req.user.role !== "admin") {
      return res.status(403).json({ error: "Admin access required" });
    }
    try {
      const schema = z.object({
        username: z.string().min(3).max(50),
        password: z.string().min(6),
        firstName: z.string().optional(),
        lastName: z.string().optional(),
        email: z.string().email().optional(),
      });
      
      const { username, password, firstName, lastName, email } = schema.parse(req.body);
      
      const existingUser = await storage.getUserByUsername(username);
      if (existingUser) {
        return res.status(400).json({ error: "Username already taken" });
      }
      
      if (email) {
        const existingEmail = await storage.getUserByEmail(email);
        if (existingEmail) {
          return res.status(400).json({ error: "Email already registered" });
        }
      }
      
      const hashedPassword = await hashPassword(password);
      
      const newAdmin = await storage.createUser({
        username,
        password: hashedPassword,
        firstName: firstName || null,
        lastName: lastName || null,
        email: email || null,
        role: "admin",
        accountType: "admin",
        stars: 0,
      });
      
      res.json({ 
        success: true, 
        message: "Admin account created successfully",
        user: {
          id: newAdmin.id,
          username: newAdmin.username,
          firstName: newAdmin.firstName,
          lastName: newAdmin.lastName,
          email: newAdmin.email,
          role: newAdmin.role,
        }
      });
    } catch (error) {
      console.error("Error creating admin:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Invalid input data", details: error.errors });
      }
      res.status(500).json({ error: "Failed to create admin account" });
    }
  });

  // ========== FAMILY ACCOUNT ROUTES ==========
  
  // Family signup - Create parent account and family
  app.post("/api/family/signup", async (req, res) => {
    try {
      const schema = z.object({
        username: z.string().min(3).max(50),
        password: z.string().min(6),
        firstName: z.string().min(1).max(100),
        lastName: z.string().min(1).max(100),
        email: z.string().email(),
      });
      
      const { username, password, firstName, lastName, email } = schema.parse(req.body);
      
      const existingUser = await storage.getUserByUsername(username);
      if (existingUser) {
        return res.status(400).json({ error: "Username already taken" });
      }
      
      const existingEmail = await storage.getUserByEmail(email);
      if (existingEmail) {
        const sub = await getUserActiveSubscription(existingEmail.id);
        if (sub.active) {
          return res.status(409).json({
            error: "An account with this email already has an active subscription. Please log in instead — you don't need to create another account or pay again.",
            code: "ACTIVE_ACCOUNT_EXISTS",
            alreadyActive: true,
          });
        }
        return res.status(400).json({ error: "Email already registered" });
      }
      
      const hashedPassword = await hashPassword(password);
      
      const user = await storage.createUser({
        username,
        password: hashedPassword,
        firstName,
        lastName,
        email,
        role: "parent",
        accountType: "family_parent",
      });
      
      const family = await storage.createFamilyAccount(user.id);
      
      req.login(user, (err) => {
        if (err) {
          console.error("Login error after family signup:", err);
          return res.status(500).json({ error: "Account created but login failed" });
        }
        
        res.json({
          user: {
            id: user.id,
            username: user.username,
            firstName: user.firstName,
            lastName: user.lastName,
            email: user.email,
            role: user.role,
            accountType: user.accountType,
            stars: user.stars,
          },
          family: {
            id: family.id,
            vpcStatus: family.vpcStatus,
          },
          requiresPayment: true,
        });
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Invalid input", details: error.errors });
      }
      console.error("Error in family signup:", error);
      res.status(500).json({ error: "Failed to create family account" });
    }
  });
  
  // Stubbed payment confirmation (simulates successful Stripe payment)
  // Requires authentication and verifies the caller is the family's parent
  app.post("/api/family/payment/confirm", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const userId = (req.user as User).id;
      
      // Get the user's family membership to verify they are a parent
      const membership = await storage.getFamilyMemberByUserId(userId);
      if (!membership || membership.role !== "parent") {
        return res.status(403).json({ error: "Only family parents can verify VPC" });
      }
      
      const family = await storage.getFamilyAccount(membership.familyId);
      if (!family) {
        return res.status(404).json({ error: "Family account not found" });
      }
      
      if (family.vpcStatus === "verified") {
        return res.json({ message: "VPC already verified", family });
      }
      
      // Record payment first before verifying VPC
      try {
        await storage.createPaymentRecord({
          familyId: family.id,
          userId: userId,
          amount: 500,
          paymentMethod: "stripe",
          description: "Family account annual subscription",
          status: "completed",
        });
      } catch (paymentError) {
        console.error("Error recording payment:", paymentError);
        return res.status(500).json({ error: "Failed to record payment" });
      }
      
      // Set subscription expiration to 1 year from now
      const subscriptionExpiresAt = new Date();
      subscriptionExpiresAt.setFullYear(subscriptionExpiresAt.getFullYear() + 1);
      
      await storage.updateFamilyAccount(family.id, {
        subscriptionExpiresAt,
        lastPaymentMethod: "stripe",
      });
      
      const updatedFamily = await storage.verifyFamilyVpc(family.id);
      
      res.json({
        success: true,
        message: "VPC verified successfully (stubbed payment)",
        family: updatedFamily,
      });
    } catch (error) {
      console.error("Error confirming payment:", error);
      res.status(500).json({ error: "Failed to confirm payment" });
    }
  });
  
  // Get current user's family info with optional date filter for metrics
  app.get("/api/family", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const userId = req.user!.id;
      const dateFilter = req.query.dateFilter as string | undefined;
      
      const familyMember = await storage.getFamilyMemberByUserId(userId);
      if (!familyMember) {
        return res.status(404).json({ error: "Not a member of any family" });
      }
      
      const family = await storage.getFamilyAccount(familyMember.familyId);
      if (!family) {
        return res.status(404).json({ error: "Family account not found" });
      }
      
      const members = await storage.getFamilyMembers(family.id);
      
      // Get metrics for children
      const childUserIds = members.filter(m => m.role === "child").map(m => m.userId);
      const childMetrics = await storage.getChildrenMetrics(childUserIds, dateFilter);
      const metricsMap = new Map(childMetrics.map(m => [m.userId, m]));
      
      res.json({
        family,
        members: members.map(m => {
          const metrics = metricsMap.get(m.userId);
          return {
            id: m.id,
            userId: m.userId,
            role: m.role,
            status: m.status,
            user: {
              id: m.user.id,
              username: m.user.username,
              firstName: m.user.firstName,
              lastName: m.user.lastName,
              stars: m.user.stars,
              accountType: m.user.accountType,
              gamesPlayed: metrics?.gamesPlayed || 0,
              lastActive: metrics?.lastActive || null,
              starsEarned: metrics?.starsEarned || 0,
              accuracy: metrics?.accuracy || 0,
            },
          };
        }),
        isParent: familyMember.role === "parent",
      });
    } catch (error) {
      console.error("Error fetching family:", error);
      res.status(500).json({ error: "Failed to fetch family info" });
    }
  });
  
  // Get account info with payment history (for My Account dialog)
  app.get("/api/family/account", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const userId = req.user!.id;
      const user = await storage.getUser(userId);
      
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }
      
      // For non-family accounts, return basic info
      if (user.accountType !== 'family_parent' && user.accountType !== 'family_child') {
        return res.json({
          accountType: user.accountType,
          createdAt: user.createdAt,
          paymentHistory: [],
          subscriptionExpiresAt: null,
          lastPaymentMethod: null,
          isParent: false,
        });
      }
      
      const familyMember = await storage.getFamilyMemberByUserId(userId);
      if (!familyMember) {
        return res.status(404).json({ error: "Family membership not found" });
      }
      
      const family = await storage.getFamilyAccount(familyMember.familyId);
      if (!family) {
        return res.status(404).json({ error: "Family account not found" });
      }
      
      const paymentHistory = await storage.getPaymentHistory(family.id);
      
      // Use the stored subscriptionExpiresAt from the family account
      // This is calculated correctly when payments are made:
      // - 1 year from payment date if subscription was expired
      // - 1 year from previous expiration date if subscription was still active
      
      res.json({
        accountType: user.accountType,
        createdAt: family.createdAt,
        subscriptionExpiresAt: family.subscriptionExpiresAt,
        lastPaymentMethod: family.lastPaymentMethod,
        subscriptionAmount: family.subscriptionAmount,
        vpcStatus: family.vpcStatus,
        autoRenew: family.autoRenew,
        stripeSubscriptionId: family.stripeSubscriptionId,
        emailVerifiedAt: family.emailVerifiedAt,
        legalAcceptedAt: family.legalAcceptedAt,
        appliedPromoCode: family.appliedPromoCode || null,
        promoDiscountPercent: family.promoDiscountPercent || 0,
        isParent: familyMember.role === 'parent',
        paymentHistory: paymentHistory.map(p => ({
          id: p.id,
          amount: p.amount,
          paymentMethod: p.paymentMethod,
          paymentDate: p.paymentDate,
          description: p.description,
          status: p.status,
        })),
      });
    } catch (error) {
      console.error("Error fetching account info:", error);
      res.status(500).json({ error: "Failed to fetch account info" });
    }
  });

  // Sync subscription status directly from Stripe (fallback for missed webhooks)
  app.post("/api/family/sync-subscription", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const user = req.user as any;
      const family = await storage.getFamilyAccountByParentId(user.id);
      if (!family) return res.status(404).json({ error: "Family account not found" });
      if (!family.stripeSubscriptionId) return res.json({ synced: false, reason: "No subscription on file" });

      const { getUncachableStripeClient } = await import("./stripeClient");
      const stripe = await getUncachableStripeClient();

      let subscription: any;
      try {
        subscription = await stripe.subscriptions.retrieve(family.stripeSubscriptionId, {
          expand: ["latest_invoice"],
        });
      } catch (stripeErr: any) {
        console.warn(`[sync-subscription] Could not retrieve subscription ${family.stripeSubscriptionId}:`, stripeErr.message);
        return res.json({ synced: false, reason: "Subscription not found in Stripe" });
      }

      if (subscription.status !== "active" && subscription.status !== "trialing") {
        return res.json({ synced: false, reason: `Subscription status is ${subscription.status}` });
      }

      // Determine the correct expiry from the subscription's current period end
      const periodEnd = new Date(subscription.current_period_end * 1000);
      const currentExpiry = family.subscriptionExpiresAt ? new Date(family.subscriptionExpiresAt) : null;

      // Only update if Stripe says the period end is meaningfully later than what we have stored
      if (!currentExpiry || periodEnd > currentExpiry) {
        const interval = subscription.items?.data?.[0]?.price?.recurring?.interval;
        const isMonthly = interval === "month";
        const latestInvoice = subscription.latest_invoice as any;
        const amountCents = latestInvoice?.amount_paid ?? family.subscriptionAmount ?? 0;

        await storage.updateFamilyAccount(family.id, {
          subscriptionExpiresAt: periodEnd,
          vpcStatus: "verified",
          autoRenew: !subscription.cancel_at_period_end,
          subscriptionAmount: amountCents,
        });

        // Record a payment if the latest invoice isn't already tracked
        if (latestInvoice?.id && latestInvoice?.status === "paid" && latestInvoice?.billing_reason === "subscription_cycle") {
          const existing = await storage.getPaymentHistory(family.id);
          const alreadyRecorded = existing.some((p: any) => p.stripePaymentIntentId === latestInvoice.payment_intent);
          if (!alreadyRecorded) {
            await storage.createPaymentRecord({
              familyId: family.id,
              userId: family.primaryParentUserId,
              amount: amountCents,
              paymentMethod: "stripe",
              description: isMonthly ? "Family account monthly renewal" : "Family account annual renewal",
              stripePaymentIntentId: typeof latestInvoice.payment_intent === "string" ? latestInvoice.payment_intent : null,
              status: "completed",
            });
          }
        }

        console.log(`[sync-subscription] Updated family ${family.id} — new expiry ${periodEnd.toISOString()}`);
        return res.json({ synced: true, subscriptionExpiresAt: periodEnd });
      }

      return res.json({ synced: false, reason: "Stored expiry is already current" });
    } catch (error: any) {
      console.error("Error syncing subscription:", error);
      res.status(500).json({ error: "Failed to sync subscription" });
    }
  });

  // Send email verification code
  app.post("/api/family/send-email-verification", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const user = req.user as any;
      const dbUser = await storage.getUser(user.id);
      if (!dbUser?.email) return res.status(400).json({ error: "No email on file" });

      const { generateVerificationCode, storeVerificationCode } = await import("./services/emailVerification.js");
      const { sendEmailVerificationCode } = await import("./services/emailService.js");
      const code = generateVerificationCode();
      storeVerificationCode(user.id, dbUser.email, code);
      await sendEmailVerificationCode(dbUser.email, dbUser.firstName || null, code);
      res.json({ sent: true });
    } catch (err: any) {
      console.error("[send-email-verification]", err.message);
      res.status(500).json({ error: "Failed to send verification email" });
    }
  });

  // Verify email code and mark email as verified
  app.post("/api/family/verify-email", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const user = req.user as any;
      const { code } = req.body;
      if (!code) return res.status(400).json({ error: "Code is required" });

      const { verifyCode } = await import("./services/emailVerification.js");
      const result = verifyCode(user.id, code);
      if (result !== "valid") {
        const messages: Record<string, string> = {
          invalid: "Incorrect code. Please try again.",
          expired: "This code has expired. Please request a new one.",
          too_many_attempts: "Too many attempts. Please request a new code.",
        };
        return res.status(400).json({ error: messages[result] || "Invalid code" });
      }

      const family = await storage.getFamilyAccountByParentId(user.id);
      if (!family) return res.status(404).json({ error: "Family account not found" });
      await storage.updateFamilyAccount(family.id, { emailVerifiedAt: new Date() });
      res.json({ verified: true });
    } catch (err: any) {
      console.error("[verify-email]", err.message);
      res.status(500).json({ error: "Failed to verify email" });
    }
  });

  // Record legal acceptance (ToS + Privacy + Parental Consent)
  app.post("/api/family/accept-legal", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const user = req.user as any;
      const family = await storage.getFamilyAccountByParentId(user.id);
      if (!family) return res.status(404).json({ error: "Family account not found" });
      if (!family.emailVerifiedAt) return res.status(403).json({ error: "Email must be verified first" });

      const forwarded = req.headers["x-forwarded-for"];
      const ip = (typeof forwarded === "string" ? forwarded.split(",")[0].trim() : req.socket?.remoteAddress) || undefined;
      const userAgent = req.headers["user-agent"] || undefined;
      await storage.createFamilyLegalAcceptance({ familyId: family.id, userId: user.id, ipAddress: ip, userAgent });
      await storage.updateFamilyAccount(family.id, { legalAcceptedAt: new Date() });
      res.json({ accepted: true });
    } catch (err: any) {
      console.error("[accept-legal]", err.message);
      res.status(500).json({ error: "Failed to record legal acceptance" });
    }
  });

  // Toggle auto-renewal on/off (parent only)
  app.post("/api/family/auto-renew", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const userId = req.user!.id;
      const { autoRenew } = req.body;
      if (typeof autoRenew !== 'boolean') return res.status(400).json({ error: "autoRenew must be a boolean" });

      const familyMember = await storage.getFamilyMemberByUserId(userId);
      if (!familyMember || familyMember.role !== "parent") {
        return res.status(403).json({ error: "Only parents can manage auto-renewal" });
      }

      const family = await storage.getFamilyAccount(familyMember.familyId);
      if (!family) return res.status(404).json({ error: "Family account not found" });

      if (family.stripeSubscriptionId) {
        const { getUncachableStripeClient } = await import("./stripeClient");
        const stripe = await getUncachableStripeClient();
        if (autoRenew) {
          // Re-enable renewal: unset cancel_at_period_end
          await stripe.subscriptions.update(family.stripeSubscriptionId, { cancel_at_period_end: false });
        } else {
          // Disable renewal: cancel at period end (keeps access until expiry)
          await stripe.subscriptions.update(family.stripeSubscriptionId, { cancel_at_period_end: true });
        }
      }

      await storage.updateFamilyAccount(family.id, { autoRenew });
      res.json({ success: true, autoRenew });
    } catch (error: any) {
      console.error("Error updating auto-renewal:", error);
      res.status(500).json({ error: error.message || "Failed to update auto-renewal" });
    }
  });

  // Renew subscription (parent only) - stubbed for Stripe
  app.post("/api/family/renew", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const userId = req.user!.id;
      
      const familyMember = await storage.getFamilyMemberByUserId(userId);
      if (!familyMember || familyMember.role !== "parent") {
        return res.status(403).json({ error: "Only parents can renew subscriptions" });
      }
      
      const family = await storage.getFamilyAccount(familyMember.familyId);
      if (!family) {
        return res.status(404).json({ error: "Family account not found" });
      }
      
      // STUBBED: In production, this would integrate with Stripe
      // For now, we simulate a successful payment
      const paymentMethod = req.body.paymentMethod || family.lastPaymentMethod || "card_stub";
      const amount = 500; // $5.00 in cents
      
      // Add payment record
      await storage.createPaymentRecord({
        familyId: family.id,
        userId,
        amount,
        paymentMethod,
        description: "Annual subscription renewal",
        status: "completed",
      });
      
      // Calculate new expiration date (1 year from now or 1 year from current expiration if still valid)
      const now = new Date();
      let newExpirationDate: Date;
      if (family.subscriptionExpiresAt && new Date(family.subscriptionExpiresAt) > now) {
        // Extend from current expiration
        newExpirationDate = new Date(family.subscriptionExpiresAt);
        newExpirationDate.setFullYear(newExpirationDate.getFullYear() + 1);
      } else {
        // Set to 1 year from now
        newExpirationDate = new Date();
        newExpirationDate.setFullYear(newExpirationDate.getFullYear() + 1);
      }
      
      // Update family account
      await storage.updateFamilyAccount(family.id, {
        subscriptionExpiresAt: newExpirationDate,
        lastPaymentMethod: paymentMethod,
      });
      
      res.json({
        success: true,
        message: "Subscription renewed successfully",
        newExpirationDate,
      });
    } catch (error) {
      console.error("Error renewing subscription:", error);
      res.status(500).json({ error: "Failed to renew subscription" });
    }
  });
  
  // Create child account (parent only)
  app.post("/api/family/children", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const userId = req.user!.id;
      
      const familyMember = await storage.getFamilyMemberByUserId(userId);
      if (!familyMember || familyMember.role !== "parent") {
        return res.status(403).json({ error: "Only parents can create child accounts" });
      }
      
      const family = await storage.getFamilyAccount(familyMember.familyId);
      if (!family || family.vpcStatus !== "verified") {
        return res.status(403).json({ error: "VPC verification required before adding children" });
      }
      
      const schema = z.object({
        username: z.string().min(3).max(50),
        password: z.string().min(4),
        firstName: z.string().min(1, "First name is required").max(100),
      });
      
      const { username, password, firstName } = schema.parse(req.body);
      
      const existingUser = await storage.getUserByUsername(username);
      if (existingUser) {
        return res.status(400).json({ error: "Username already taken" });
      }
      
      const hashedPassword = await hashPassword(password);
      
      const child = await storage.createUser({
        username,
        password: hashedPassword,
        firstName: firstName || null,
        lastName: null,
        role: "student",
        accountType: "family_child",
      });
      
      await storage.createFamilyMember({
        familyId: family.id,
        userId: child.id,
        role: "child",
        status: "active",
      });
      
      res.json({
        success: true,
        child: {
          id: child.id,
          username: child.username,
          firstName: child.firstName,
          lastName: child.lastName,
          accountType: child.accountType,
        },
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Invalid input", details: error.errors });
      }
      console.error("Error creating child account:", error);
      res.status(500).json({ error: "Failed to create child account" });
    }
  });
  
  // Update child account (parent only)
  app.patch("/api/family/children/:childId", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const userId = req.user!.id;
      const childId = parseInt(req.params.childId);
      
      if (isNaN(childId)) {
        return res.status(400).json({ error: "Invalid child ID" });
      }
      
      const familyMember = await storage.getFamilyMemberByUserId(userId);
      if (!familyMember || familyMember.role !== "parent") {
        return res.status(403).json({ error: "Only parents can update child accounts" });
      }
      
      const childMember = await storage.getFamilyMemberByUserId(childId);
      if (!childMember || childMember.familyId !== familyMember.familyId) {
        return res.status(404).json({ error: "Child not found in your family" });
      }
      
      const schema = z.object({
        firstName: z.string().min(1).max(100).optional(),
        password: z.string().min(4).optional(),
      });
      
      const updates = schema.parse(req.body);
      
      const profileUpdates: any = {};
      if (updates.firstName !== undefined) profileUpdates.firstName = updates.firstName;
      
      if (Object.keys(profileUpdates).length > 0) {
        await storage.updateUserProfile(childId, profileUpdates);
      }
      
      if (updates.password) {
        const hashedPassword = await hashPassword(updates.password);
        await storage.updateUserPassword(childId, hashedPassword);
      }
      
      const updatedChild = await storage.getUser(childId);
      
      res.json({
        success: true,
        child: {
          id: updatedChild!.id,
          username: updatedChild!.username,
          firstName: updatedChild!.firstName,
          lastName: updatedChild!.lastName,
        },
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Invalid input", details: error.errors });
      }
      console.error("Error updating child account:", error);
      res.status(500).json({ error: "Failed to update child account" });
    }
  });
  
  // Remove child from family (parent only)
  app.delete("/api/family/children/:childId", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const userId = req.user!.id;
      const childId = parseInt(req.params.childId);
      
      if (isNaN(childId)) {
        return res.status(400).json({ error: "Invalid child ID" });
      }
      
      const familyMember = await storage.getFamilyMemberByUserId(userId);
      if (!familyMember || familyMember.role !== "parent") {
        return res.status(403).json({ error: "Only parents can remove child accounts" });
      }
      
      const childMember = await storage.getFamilyMemberByUserId(childId);
      if (!childMember || childMember.familyId !== familyMember.familyId || childMember.role !== "child") {
        return res.status(404).json({ error: "Child not found in your family" });
      }
      
      await storage.removeFamilyMember(familyMember.familyId, childId);
      await storage.deleteUserAndAllData(childId);
      
      res.json({ success: true, message: "Child account deleted" });
    } catch (error) {
      console.error("Error removing child:", error);
      res.status(500).json({ error: "Failed to remove child" });
    }
  });

  // ── School Account Routes ──────────────────────────────────────────────

  // Create a school admin account + school record
  const FREE_EMAIL_DOMAINS = new Set([
    "gmail.com", "yahoo.com", "hotmail.com", "outlook.com", "aol.com",
    "icloud.com", "live.com", "msn.com", "me.com", "mac.com",
    "protonmail.com", "proton.me", "ymail.com", "googlemail.com",
    "mail.com", "zoho.com", "gmx.com", "tutanota.com", "fastmail.com",
    "yahoo.co.uk", "hotmail.co.uk", "yahoo.ca",
  ]);

  app.post("/api/school/signup", async (req, res) => {
    try {
      const schema = z.object({
        username: z.string().min(3).max(50),
        password: z.string().min(6),
        firstName: z.string().min(1).max(100),
        lastName: z.string().min(1).max(100),
        email: z.string().email(),
        schoolName: z.string().min(1).max(200),
        agreedToTos: z.boolean(),
        agreedToDpa: z.boolean(),
        certifiedAuthority: z.boolean(),
        certifiedCoppaSchoolException: z.boolean(),
        certifiedEducationalUseOnly: z.boolean(),
        certifiedFerpaAcknowledgment: z.boolean(),
        certifiedAccuracyOfInfo: z.boolean(),
      });

      const {
        username, password, firstName, lastName, email, schoolName,
        agreedToTos, agreedToDpa,
        certifiedAuthority, certifiedCoppaSchoolException, certifiedEducationalUseOnly,
        certifiedFerpaAcknowledgment, certifiedAccuracyOfInfo,
      } = schema.parse(req.body);

      // Enforce school-issued email (block free providers + require school TLD)
      const emailDomain = email.split("@")[1]?.toLowerCase() ?? "";
      if (FREE_EMAIL_DOMAINS.has(emailDomain)) {
        return res.status(400).json({ error: "Please use a school-issued email address. Free email providers (Gmail, Yahoo, Hotmail, etc.) are not accepted." });
      }
      const ALLOWED_SCHOOL_TLDS = [".edu", ".org", ".school", ".ac.uk", ".sch.uk", ".edu.au", ".edu.ca", ".ac.nz", ".edu.in"];
      const hasSchoolTld = ALLOWED_SCHOOL_TLDS.some((tld) => emailDomain.endsWith(tld)) || emailDomain.includes(".k12.");
      if (!hasSchoolTld) {
        return res.status(400).json({ error: "School email must end in .edu, .org, .school, or another recognized educational domain (e.g. .ac.uk, .k12.*.us)." });
      }

      // All legal agreements and certifications are required
      if (!agreedToTos) return res.status(400).json({ error: "You must agree to the School Terms of Service." });
      if (!agreedToDpa) return res.status(400).json({ error: "You must agree to the Student Data Privacy Addendum." });
      if (!certifiedAuthority) return res.status(400).json({ error: "You must certify your authority to bind the school." });
      if (!certifiedCoppaSchoolException) return res.status(400).json({ error: "You must certify COPPA school consent and parental consent obtained." });
      if (!certifiedEducationalUseOnly) return res.status(400).json({ error: "You must certify educational use only." });
      if (!certifiedFerpaAcknowledgment) return res.status(400).json({ error: "You must acknowledge FERPA obligations." });
      if (!certifiedAccuracyOfInfo) return res.status(400).json({ error: "You must certify the accuracy of registration information." });

      const existingUser = await storage.getUserByUsername(username);
      if (existingUser) return res.status(400).json({ error: "Username already taken" });

      const existingEmail = await storage.getUserByEmail(email);
      if (existingEmail) {
        const sub = await getUserActiveSubscription(existingEmail.id);
        if (sub.active) {
          return res.status(409).json({
            error: "An account with this email already has an active subscription. Please log in instead — you don't need to create another account or pay again.",
            code: "ACTIVE_ACCOUNT_EXISTS",
            alreadyActive: true,
          });
        }
        return res.status(400).json({ error: "Email already registered" });
      }

      const hashedPassword = await hashPassword(password);

      const user = await storage.createUser({
        username,
        password: hashedPassword,
        firstName,
        lastName,
        email,
        role: "school_admin",
        accountType: "school",
      });

      const school = await storage.createSchoolAccount(user.id, schoolName);

      // Permanently record the COPPA certification timestamp
      await storage.updateSchoolAccount(school.id, { coppaCertifiedAt: new Date() });

      // Log legally-binding agreement acceptances (append-only)
      const clientIp = getClientIp(req);
      const encryptedIp = (() => { try { return encrypt(clientIp); } catch { return null; } })();
      const userAgentStr = req.headers["user-agent"] ?? null;

      await Promise.all([
        // Document text-snapshot logs (append-only, immutable)
        storage.createAgreementAcceptance({
          userId: user.id,
          accountType: "school_admin",
          agreementType: "school_tos",
          agreementVersion: AGREEMENT_VERSIONS.school_tos,
          ipAddress: encryptedIp,
          userAgent: userAgentStr,
          textSnapshot: hashAgreementText("school_tos"),
          certificationCheckbox: true,
        }),
        storage.createAgreementAcceptance({
          userId: user.id,
          accountType: "school_admin",
          agreementType: "student_dpa",
          agreementVersion: AGREEMENT_VERSIONS.student_dpa,
          ipAddress: encryptedIp,
          userAgent: userAgentStr,
          textSnapshot: hashAgreementText("student_dpa"),
          certificationCheckbox: true,
        }),
        // Structured certification record with all required boolean fields
        storage.createSchoolCertification({
          schoolId: school.id,
          adminUserId: user.id,
          certifiedAuthority: true,
          certifiedCoppaSchoolException: true,
          certifiedParentalConsentObtained: true,
          certifiedEducationalUseOnly: true,
          certifiedFerpaAcknowledgment: true,
          certifiedAccuracyOfInfo: true,
          agreedToTos: true,
          agreedToDpa: true,
          agreementVersion: SCHOOL_CERTIFICATION_VERSION,
          ipAddress: encryptedIp,
          userAgent: userAgentStr,
        }),
      ]);

      console.log(`[LEGAL] School admin ${user.username} (${email}) completed full legal certification v${SCHOOL_CERTIFICATION_VERSION} for school "${schoolName}" (school_id=${school.id}) at ${new Date().toISOString()} — TOS v${AGREEMENT_VERSIONS.school_tos}, DPA v${AGREEMENT_VERSIONS.student_dpa}, authority+COPPA+FERPA+edu-use+accuracy all certified`);

      req.login(user, (err) => {
        if (err) {
          console.error("Login error after school signup:", err);
          return res.status(500).json({ error: "Account created but login failed" });
        }
        res.json({
          user: {
            id: user.id,
            username: user.username,
            firstName: user.firstName,
            lastName: user.lastName,
            email: user.email,
            role: user.role,
            accountType: user.accountType,
            stars: user.stars,
          },
          school: {
            id: school.id,
            schoolName: school.schoolName,
            verificationStatus: school.verificationStatus,
          },
          requiresPayment: true,
        });
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Invalid input", details: error.errors });
      }
      console.error("Error in school signup:", error);
      res.status(500).json({ error: "Failed to create school account" });
    }
  });

  // Simulate adult-verification payment for school account
  app.post("/api/school/payment/confirm", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const userId = (req.user as User).id;

      const school = await storage.getSchoolAccountByAdminId(userId);
      if (!school) {
        const member = await storage.getSchoolMemberByUserId(userId);
        if (!member || member.role !== "admin") {
          return res.status(403).json({ error: "Only the school admin can verify the account" });
        }
      }

      const schoolAccount = school || (await storage.getSchoolAccount((await storage.getSchoolMemberByUserId(userId))!.schoolId));
      if (!schoolAccount) return res.status(404).json({ error: "School account not found" });

      if (schoolAccount.verificationStatus === "verified") {
        return res.json({ message: "School already verified", school: schoolAccount });
      }

      const updatedSchool = await storage.verifySchoolAccount(schoolAccount.id);

      await storage.createSchoolPayment({
        schoolId: schoolAccount.id,
        userId: (req.user as User).id,
        amount: schoolAccount.subscriptionAmount ?? 99,
        description: "Adult verification fee",
        paymentMethod: "adult_verification",
        status: "completed",
      });

      res.json({
        success: true,
        message: "School account verified (simulated payment)",
        school: updatedSchool,
      });
    } catch (error) {
      console.error("Error confirming school payment:", error);
      res.status(500).json({ error: "Failed to confirm payment" });
    }
  });

  // Get payment history for the school (admin only)
  app.get("/api/school/payments", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const userId = req.user!.id;

      let school = await storage.getSchoolAccountByAdminId(userId);
      if (!school) {
        const member = await storage.getSchoolMemberByUserId(userId);
        if (!member || member.role !== "admin") {
          return res.status(403).json({ error: "Only school admins can view payment history" });
        }
        school = await storage.getSchoolAccount(member.schoolId);
      }
      if (!school) return res.status(404).json({ error: "School account not found" });

      const payments = await storage.getSchoolPayments(school.id);
      res.json({ payments });
    } catch (error) {
      console.error("Error fetching school payments:", error);
      res.status(500).json({ error: "Failed to fetch payment history" });
    }
  });

  // Get current school account info + members
  app.get("/api/school/account", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const userId = req.user!.id;

      let school = await storage.getSchoolAccountByAdminId(userId);
      if (!school) {
        const member = await storage.getSchoolMemberByUserId(userId);
        if (!member) return res.status(404).json({ error: "Not a member of any school" });
        school = await storage.getSchoolAccount(member.schoolId);
      }
      if (!school) return res.status(404).json({ error: "School account not found" });

      const members = await storage.getSchoolMembers(school.id);

      res.json({
        school,
        members: members.map(m => ({
          id: m.id,
          userId: m.userId,
          role: m.role,
          status: m.status,
          user: {
            id: m.user.id,
            username: m.user.username,
            firstName: m.user.firstName,
            lastName: m.user.lastName,
            email: m.user.email,
            stars: m.user.stars,
          },
        })),
        isAdmin: school.schoolAdminUserId === userId,
      });
    } catch (error) {
      console.error("Error fetching school account:", error);
      res.status(500).json({ error: "Failed to fetch school info" });
    }
  });

  // Add a teacher to the school (admin only)
  app.post("/api/school/teachers", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const adminUserId = req.user!.id;

      const school = await storage.getSchoolAccountByAdminId(adminUserId);
      if (!school) return res.status(403).json({ error: "Only the school admin can add teachers" });
      if (school.verificationStatus !== "verified") return res.status(403).json({ error: "School must be verified before adding members" });

      const schema = z.object({
        username: z.string().min(3).max(50),
        password: z.string().min(6),
        firstName: z.string().min(1).max(100),
        lastName: z.string().min(1).max(100),
        email: z.string().email().optional(),
      });

      const { username, password, firstName, lastName, email } = schema.parse(req.body);

      const existing = await storage.getUserByUsername(username);
      if (existing) return res.status(400).json({ error: "Username already taken" });

      const hashedPassword = await hashPassword(password);
      const teacher = await storage.createUser({
        username,
        password: hashedPassword,
        firstName,
        lastName,
        email: email || null,
        role: "teacher",
        accountType: "school",
      });

      await storage.addSchoolMember(school.id, teacher.id, "teacher");

      res.json({ success: true, teacher: { id: teacher.id, username: teacher.username, firstName: teacher.firstName, lastName: teacher.lastName } });
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: "Invalid input", details: error.errors });
      console.error("Error adding teacher:", error);
      res.status(500).json({ error: "Failed to add teacher" });
    }
  });

  // Add a student to the school (admin or teacher)
  app.post("/api/school/students", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const callerUserId = req.user!.id;

      const callerMember = await storage.getSchoolMemberByUserId(callerUserId);
      if (!callerMember || !["admin", "teacher"].includes(callerMember.role)) {
        return res.status(403).json({ error: "Only school admins or teachers can add students" });
      }

      const school = await storage.getSchoolAccount(callerMember.schoolId);
      if (!school) return res.status(404).json({ error: "School not found" });
      if (school.verificationStatus !== "verified") return res.status(403).json({ error: "School must be verified before adding members" });

      const schema = z.object({
        username: z.string().min(3).max(50),
        password: z.string().min(4),
        firstName: z.string().min(1).max(100),
        lastInitial: z.string().min(1).max(1).regex(/^[a-zA-Z]$/),
      });

      const { username, password, firstName, lastInitial } = schema.parse(req.body);

      const existing = await storage.getUserByUsername(username);
      if (existing) return res.status(400).json({ error: "Username already taken" });

      const hashedPassword = await hashPassword(password);
      const student = await storage.createUser({
        username,
        password: hashedPassword,
        firstName,
        lastName: lastInitial.toUpperCase(),
        email: null,
        role: "student",
        accountType: "school",
      });

      await storage.addSchoolMember(school.id, student.id, "student");

      res.json({ success: true, student: { id: student.id, username: student.username, firstName: student.firstName, lastName: student.lastName } });
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: "Invalid input", details: error.errors });
      console.error("Error adding student:", error);
      res.status(500).json({ error: "Failed to add student" });
    }
  });

  // Remove a school member (admin only)
  app.delete("/api/school/members/:memberId", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const adminUserId = req.user!.id;
      const memberId = parseInt(req.params.memberId);

      if (isNaN(memberId)) return res.status(400).json({ error: "Invalid member ID" });

      const school = await storage.getSchoolAccountByAdminId(adminUserId);
      if (!school) return res.status(403).json({ error: "Only the school admin can remove members" });

      const members = await storage.getSchoolMembersBySchoolId(school.id);
      const target = members.find(m => m.id === memberId);
      if (!target) return res.status(404).json({ error: "Member not found in your school" });
      if (target.role === "admin") return res.status(400).json({ error: "Cannot remove the school admin" });

      await storage.removeSchoolMember(memberId);
      await storage.deleteUserAndAllData(target.userId);

      res.json({ success: true, message: "Member removed" });
    } catch (error) {
      console.error("Error removing school member:", error);
      res.status(500).json({ error: "Failed to remove member" });
    }
  });

  // School usage metrics (admin/teacher access)
  app.get("/api/school/metrics", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const userId = req.user!.id;
      const member = await storage.getSchoolMemberByUserId(userId);
      if (!member) return res.status(403).json({ error: "Not a school member" });

      const { startDate, endDate } = req.query;
      const start = startDate ? new Date(startDate as string) : undefined;
      let end: Date | undefined;
      if (endDate) {
        end = new Date(endDate as string);
        end.setHours(23, 59, 59, 999);
      }

      const metrics = await storage.getSchoolMetrics(member.schoolId, start, end);
      res.json(metrics);
    } catch (error) {
      console.error("Error fetching school metrics:", error);
      res.status(500).json({ error: "Failed to fetch metrics" });
    }
  });

  // Bulk create teachers
  app.post("/api/school/teachers/bulk", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const adminUserId = req.user!.id;
      const school = await storage.getSchoolAccountByAdminId(adminUserId);
      if (!school) return res.status(403).json({ error: "Only school admins can bulk-import teachers" });
      if (school.verificationStatus !== "verified") return res.status(403).json({ error: "School must be verified before adding members" });

      const rowSchema = z.object({
        username: z.string().min(3).max(50),
        password: z.string().min(6),
        firstName: z.string().min(1).max(100),
        lastName: z.string().min(1).max(100),
        email: z.string().email().optional().or(z.literal("")),
      });

      const rows: unknown[] = req.body.teachers;
      if (!Array.isArray(rows) || rows.length === 0) return res.status(400).json({ error: "No teacher rows provided" });

      const results: { row: number; username: string; status: "ok" | "error"; error?: string }[] = [];
      for (let i = 0; i < rows.length; i++) {
        try {
          const data = rowSchema.parse(rows[i]);
          const existing = await storage.getUserByUsername(data.username);
          if (existing) { results.push({ row: i + 1, username: data.username, status: "error", error: "Username already taken" }); continue; }
          const hashed = await hashPassword(data.password);
          const teacher = await storage.createUser({ username: data.username, password: hashed, firstName: data.firstName, lastName: data.lastName, email: data.email || null, role: "teacher", accountType: "school" });
          await storage.addSchoolMember(school.id, teacher.id, "teacher");
          results.push({ row: i + 1, username: data.username, status: "ok" });
        } catch (e: any) {
          results.push({ row: i + 1, username: (rows[i] as any)?.username ?? `row ${i + 1}`, status: "error", error: e instanceof z.ZodError ? e.errors.map((x: any) => x.message).join(", ") : (e.message ?? "Unknown error") });
        }
      }

      res.json({ results, created: results.filter(r => r.status === "ok").length, failed: results.filter(r => r.status === "error").length });
    } catch (error) {
      console.error("Error bulk-importing teachers:", error);
      res.status(500).json({ error: "Failed to bulk-import teachers" });
    }
  });

  // Bulk create students
  app.post("/api/school/students/bulk", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const callerUserId = req.user!.id;
      const callerMember = await storage.getSchoolMemberByUserId(callerUserId);
      if (!callerMember || !["admin", "teacher"].includes(callerMember.role)) return res.status(403).json({ error: "Only school admins or teachers can bulk-import students" });

      const school = await storage.getSchoolAccount(callerMember.schoolId);
      if (!school) return res.status(404).json({ error: "School not found" });
      if (school.verificationStatus !== "verified") return res.status(403).json({ error: "School must be verified before adding members" });

      const rowSchema = z.object({
        username: z.string().min(3).max(50),
        password: z.string().min(4),
        firstName: z.string().min(1).max(100),
        lastInitial: z.string().min(1).max(1).regex(/^[a-zA-Z]$/),
      });

      const rows: unknown[] = req.body.students;
      if (!Array.isArray(rows) || rows.length === 0) return res.status(400).json({ error: "No student rows provided" });

      const results: { row: number; username: string; status: "ok" | "error"; error?: string }[] = [];
      for (let i = 0; i < rows.length; i++) {
        try {
          const data = rowSchema.parse(rows[i]);
          const existing = await storage.getUserByUsername(data.username);
          if (existing) { results.push({ row: i + 1, username: data.username, status: "error", error: "Username already taken" }); continue; }
          const hashed = await hashPassword(data.password);
          const student = await storage.createUser({ username: data.username, password: hashed, firstName: data.firstName, lastName: data.lastName ? data.lastName : data.lastInitial.toUpperCase(), email: null, role: "student", accountType: "school" });
          await storage.addSchoolMember(school.id, student.id, "student");
          results.push({ row: i + 1, username: data.username, status: "ok" });
        } catch (e: any) {
          results.push({ row: i + 1, username: (rows[i] as any)?.username ?? `row ${i + 1}`, status: "error", error: e instanceof z.ZodError ? e.errors.map((x: any) => x.message).join(", ") : (e.message ?? "Unknown error") });
        }
      }

      res.json({ results, created: results.filter(r => r.status === "ok").length, failed: results.filter(r => r.status === "error").length });
    } catch (error) {
      console.error("Error bulk-importing students:", error);
      res.status(500).json({ error: "Failed to bulk-import students" });
    }
  });

  // ── Stripe Checkout ──────────────────────────────────────────────────────────

  // Return the Stripe publishable key (needed by frontend to load Stripe.js)
  app.get("/api/stripe/publishable-key", async (req, res) => {
    try {
      const { getStripePublishableKey } = await import("./stripeClient");
      const publishableKey = await getStripePublishableKey();
      res.json({ publishableKey });
    } catch (error: any) {
      res.status(500).json({ error: "Stripe not configured" });
    }
  });

  // Create a Stripe Checkout session
  // type: 'family_subscription' | 'school_verification'
  // promoCode: optional discount code
  app.post("/api/stripe/create-checkout", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const { type, promoCode, priceInterval, autoRenew } = req.body;
      const user = req.user as any;
      if (!["family_subscription", "school_verification"].includes(type)) {
        return res.status(400).json({ error: "Invalid checkout type" });
      }

      // Safeguard against accidental double-payment across Apple IAP and Stripe.
      if (type === "family_subscription") {
        const sub = await getUserActiveSubscription(user.id);
        if (sub.active) {
          // Active via the App Store: subscribing on the web would double-charge,
          // since an Apple subscription can only be cancelled in iOS Settings —
          // we can't cancel it for them. Block regardless of intent.
          if (sub.method === "apple_iap") {
            return res.status(409).json({
              error: "You already have an active subscription through the App Store. To avoid being charged twice, please manage it in your iPhone or iPad Settings instead of subscribing again on the web.",
              code: "ALREADY_SUBSCRIBED_APPLE",
            });
          }
          // Active via Google Play: same reasoning — a Play subscription can only
          // be cancelled in the Play Store, so block to avoid a double charge.
          if (sub.method === "google_play") {
            return res.status(409).json({
              error: "You already have an active subscription through Google Play. To avoid being charged twice, please manage it in the Google Play Store (Payments & subscriptions) instead of subscribing again on the web.",
              code: "ALREADY_SUBSCRIBED_GOOGLE",
            });
          }
          // Active via Stripe (or other web payment): allow only the deliberate
          // "renew early" / plan-switch flow (which stacks the term and cancels
          // the old subscription). Any other path is an accidental re-subscribe.
          const isRenewal = (req.body?.intent ?? "") === "renew";
          if (!isRenewal) {
            return res.status(409).json({
              error: "You already have an active subscription, so there's no need to pay again. You can manage or renew it from your account page.",
              code: "ALREADY_SUBSCRIBED",
            });
          }
        }
      }

      const { getUncachableStripeClient } = await import("./stripeClient");
      const stripe = await getUncachableStripeClient();

      const baseUrl = process.env.REPLIT_DEPLOYMENT === '1'
        ? 'https://spellingplayground.com'
        : `https://${process.env.REPLIT_DOMAINS?.split(',')[0] || req.get('host')}`;

      // Look up the product and price directly via Stripe API (most reliable)
      let priceId: string | undefined;
      try {
        const products = await stripe.products.search({
          query: `metadata['type']:'${type}' AND active:'true'`,
        });
        const product = products.data[0];
        if (product) {
          const prices = await stripe.prices.list({ product: product.id, active: true });
          if (type === "family_subscription" && priceInterval) {
            // Match the requested billing interval (month or year)
            const interval = priceInterval === "month" ? "month" : "year";
            const match = prices.data.find(p => p.recurring?.interval === interval);
            priceId = match?.id ?? prices.data[0]?.id;
          } else {
            // Pick lowest price as default
            prices.data.sort((a, b) => (a.unit_amount ?? 0) - (b.unit_amount ?? 0));
            priceId = prices.data[0]?.id;
          }
        }
      } catch (_e) {
        // Fall back to synced DB tables
        try {
          const { db } = await import("./db");
          const { sql: drizzleSql } = await import("drizzle-orm");
          let intervalFilter = drizzleSql``;
          if (type === "family_subscription" && priceInterval) {
            const interval = priceInterval === "month" ? "month" : "year";
            intervalFilter = drizzleSql` AND pr.recurring->>'interval' = ${interval}`;
          }
          const rows = await db.execute(drizzleSql`
            SELECT pr.id as price_id
            FROM stripe.products p
            JOIN stripe.prices pr ON pr.product = p.id
            WHERE p.metadata->>'type' = ${type}
              AND p.active = true
              AND pr.active = true
              ${intervalFilter}
            ORDER BY pr.unit_amount ASC
            LIMIT 1
          `);
          priceId = (rows.rows[0] as any)?.price_id;
        } catch (_e2) {}
      }

      // Final fallback: use the known hardcoded live price IDs so production
      // checkout never breaks even if metadata search / DB sync fails.
      if (!priceId && type === "family_subscription" && process.env.NODE_ENV === "production") {
        priceId = priceInterval === "month"
          ? "price_1TEZgPFdgAuqlk2D0ShTSkIH"   // live monthly $1.99
          : "price_1TEZgPFdgAuqlk2Dc6s31YD0";  // live annual $19.99
      }

      if (!priceId) {
        return res.status(503).json({ error: "Payment product not configured. Please contact support." });
      }

      // Build customer (get or create)
      let customerId: string | undefined;
      if (type === "family_subscription") {
        const family = await storage.getFamilyAccountByParentId(user.id);
        if (family?.stripeCustomerId) {
          customerId = family.stripeCustomerId;
        }
      } else if (type === "school_verification") {
        const schoolMember = await storage.getSchoolMemberByUserId(user.id);
        if (schoolMember) {
          const school = await storage.getSchoolAccount(schoolMember.schoolId);
          if (school?.stripeCustomerId) customerId = school.stripeCustomerId;
        }
      }

      if (!customerId) {
        const customer = await stripe.customers.create({
          email: user.email || undefined,
          name: `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.username,
          metadata: { userId: String(user.id), accountType: type },
        });
        customerId = customer.id;
        // Save customer ID
        if (type === "family_subscription") {
          const family = await storage.getFamilyAccountByParentId(user.id);
          if (family) await storage.updateFamilyAccount(family.id, { stripeCustomerId: customerId });
        } else {
          const schoolMember = await storage.getSchoolMemberByUserId(user.id);
          if (schoolMember) await storage.updateSchoolAccount(schoolMember.schoolId, { stripeCustomerId: customerId });
        }
      }

      // Apply promo code as a coupon if provided
      let discounts: any[] | undefined;
      if (promoCode) {
        const promo = await storage.getPromoCodeByCode(promoCode.trim());
        if (promo && promo.isActive && !(promo.expiresAt && new Date(promo.expiresAt) < new Date()) && !(promo.codeType === "one_time" && promo.usesCount >= 1)) {
          // Check that the promo applies to the selected plan interval
          const requestedInterval = priceInterval === "month" ? "monthly" : "annual";
          const plans = promo.applicablePlans ?? "both";
          const planAllowed = plans === "both" || plans === requestedInterval;
          if (planAllowed) {
            // Use the promo's configured duration: "once" = first period only, "forever" = all renewals
            const couponDuration = (promo.duration === "forever" && type === "family_subscription") ? "forever" : "once";
            const coupon = await stripe.coupons.create({
              percent_off: promo.discountPercent,
              duration: couponDuration,
              name: `Promo: ${promo.code}`,
              metadata: { promoCodeId: String(promo.id), promoCode: promo.code },
            });
            discounts = [{ coupon: coupon.id }];
          }
        }
      }

      const isSubscription = type === "family_subscription";
      const sessionParams: any = {
        customer: customerId,
        payment_method_types: ["card"],
        line_items: [{ price: priceId, quantity: 1 }],
        mode: isSubscription ? "subscription" : "payment",
        success_url: `${baseUrl}/checkout/success?session_id={CHECKOUT_SESSION_ID}&type=${type}`,
        cancel_url: (() => {
          if (type === "family_subscription") {
            const params = new URLSearchParams();
            if (promoCode) params.set("promo", promoCode);
            if (priceInterval) params.set("plan", priceInterval === "month" ? "month" : "year");
            const qs = params.toString();
            return `${baseUrl}/family/signup${qs ? `?${qs}` : ""}`;
          }
          return `${baseUrl}/school/signup`;
        })(),
        metadata: { userId: String(user.id), type, promoCode: promoCode || "", autoRenew: autoRenew === false ? "false" : "true" },
      };
      if (discounts) sessionParams.discounts = discounts;

      const session = await stripe.checkout.sessions.create(sessionParams);
      res.json({ url: session.url, sessionId: session.id });
    } catch (error: any) {
      console.error("Stripe checkout error:", error);
      res.status(500).json({ error: error.message || "Failed to create checkout session" });
    }
  });

  // Verify a completed Stripe Checkout session and activate the account
  app.get("/api/stripe/verify-session", async (req, res) => {
    try {
      const { session_id, type } = req.query as { session_id: string; type: string };
      if (!session_id || !type) return res.status(400).json({ error: "session_id and type are required" });

      const { getUncachableStripeClient } = await import("./stripeClient");
      const stripe = await getUncachableStripeClient();
      const session = await stripe.checkout.sessions.retrieve(session_id, { expand: ["subscription", "payment_intent"] });

      if (session.payment_status !== "paid") {
        return res.status(402).json({ error: "Payment not completed" });
      }

      // Identify the user: always trust metadata.userId (set by our server at checkout time)
      // over the browser session. The browser session may belong to a different user (e.g.
      // an admin browsing in the same browser while another user completes checkout).
      const metadataUserId = session.metadata?.userId ? parseInt(session.metadata.userId) : null;
      let user: any = null;

      if (metadataUserId) {
        user = await storage.getUser(metadataUserId);
        if (!user) return res.status(401).json({ error: "User not found" });
        const sessionUser = req.isAuthenticated() ? (req.user as any) : null;
        if (sessionUser && sessionUser.id !== metadataUserId) {
          console.log(`[verify-session] Browser session user ${sessionUser.id} differs from payer ${metadataUserId} — using payer from Stripe metadata`);
        }
      } else if (req.isAuthenticated()) {
        // Legacy fallback: no metadata userId, trust browser session
        user = req.user as any;
        console.log(`[verify-session] No metadata userId — falling back to browser session user ${user.id}`);
      } else {
        return res.status(401).json({ error: "Could not identify user — please log in and visit your account page." });
      }
      const promoCode = session.metadata?.promoCode;
      const autoRenew = session.metadata?.autoRenew !== "false";

      if (type === "family_subscription") {
        const family = await storage.getFamilyAccountByParentId(user.id);
        if (!family) return res.status(404).json({ error: "Family account not found" });

        const subscriptionObj = session.subscription as any;
        const subscriptionId = subscriptionObj?.id;
        const amount = session.amount_total ?? 0;
        // Determine plan interval from the subscription's price, not amount_total
        // (amount_total changes when a promo discount is applied)
        const priceInterval = subscriptionObj?.items?.data?.[0]?.price?.recurring?.interval;
        const isMonthly = priceInterval === "month" || (!priceInterval && amount < 1000);

        // Start from the later of today or the existing expiry (so early renewals stack)
        const now = new Date();
        const baseDate = (family.subscriptionExpiresAt && family.subscriptionExpiresAt > now)
          ? new Date(family.subscriptionExpiresAt)
          : now;
        const expiresAt = new Date(baseDate);
        if (isMonthly) {
          expiresAt.setMonth(expiresAt.getMonth() + 1);
        } else {
          expiresAt.setFullYear(expiresAt.getFullYear() + 1);
        }

        const stripeForOps = await getUncachableStripeClient();

        // If the user had a different previous subscription (plan switch), cancel it immediately
        if (family.stripeSubscriptionId && subscriptionId && family.stripeSubscriptionId !== subscriptionId) {
          try {
            await stripeForOps.subscriptions.cancel(family.stripeSubscriptionId);
            console.log(`[verify-session] Cancelled old subscription ${family.stripeSubscriptionId} after plan switch`);
          } catch (cancelErr: any) {
            console.warn(`[verify-session] Could not cancel old subscription: ${cancelErr.message}`);
          }
        }

        // If user opted out of auto-renewal, cancel the new subscription at period end
        if (!autoRenew && subscriptionId) {
          await stripeForOps.subscriptions.update(subscriptionId, { cancel_at_period_end: true });
        }

        const baseAmount = isMonthly ? 199 : 1999;
        const promoDiscountPercent = amount > 0 && amount < baseAmount
          ? Math.max(0, Math.round((1 - amount / baseAmount) * 100))
          : 0;

        await storage.updateFamilyAccount(family.id, {
          vpcStatus: "verified",
          stripeSubscriptionId: subscriptionId || null,
          subscriptionExpiresAt: expiresAt,
          lastPaymentMethod: "stripe",
          subscriptionAmount: amount,
          autoRenew,
          promoDiscountPercent,
          ...(promoCode ? { appliedPromoCode: promoCode } : {}),
        });

        // Record payment
        await storage.createPaymentRecord({
          familyId: family.id,
          userId: user.id,
          amount,
          paymentMethod: "stripe",
          description: isMonthly ? "Family account monthly subscription" : "Family account annual subscription",
          stripePaymentIntentId: typeof session.payment_intent === "string" ? session.payment_intent : (session.payment_intent as any)?.id,
          status: "completed",
        });

        // Record promo code usage (re-validate at time of redemption)
        if (promoCode) {
          const promo = await storage.getPromoCodeByCode(promoCode);
          const isExpired = promo?.expiresAt ? new Date(promo.expiresAt) < new Date() : false;
          const isUsedUp = promo?.codeType === "one_time" && (promo?.usesCount ?? 0) >= 1;
          if (promo && promo.isActive && !isExpired && !isUsedUp) {
            await storage.recordPromoCodeUsage(promo.id, user.id);
          }
        }

        // Send payment receipt email
        if (user.email) {
          try {
            const { sendPaymentReceiptEmail } = await import('./services/emailService.js');
            await sendPaymentReceiptEmail(user.email, {
              username: user.username,
              firstName: user.firstName || null,
              amountCents: amount,
              description: isMonthly ? "Family account monthly subscription" : "Family account annual subscription",
              planType: isMonthly ? "monthly" : "annual",
              expiresAt,
              paymentDate: new Date(),
              autoRenew,
            });
          } catch (emailErr) {
            console.error("Failed to send payment receipt email:", emailErr);
          }
        }

        return res.json({ success: true, accountType: "family" });
      }

      if (type === "school_verification") {
        const schoolMember = await storage.getSchoolMemberByUserId(user.id);
        if (!schoolMember) return res.status(404).json({ error: "School account not found" });

        const now = new Date();
        const subscriptionExpiresAt = new Date();
        subscriptionExpiresAt.setFullYear(subscriptionExpiresAt.getFullYear() + 1);

        await storage.updateSchoolAccount(schoolMember.schoolId, {
          verificationStatus: "verified",
          verifiedAt: now,
          subscriptionExpiresAt,
          coppaCertifiedAt: now,
        });

        const amount = session.amount_total ?? 99;
        await storage.createSchoolPayment({
          schoolId: schoolMember.schoolId,
          userId: user.id,
          amount,
          description: "School adult verification",
          paymentMethod: "stripe",
          status: "completed",
        });

        if (promoCode) {
          const promo = await storage.getPromoCodeByCode(promoCode);
          const isExpired = promo?.expiresAt ? new Date(promo.expiresAt) < new Date() : false;
          const isUsedUp = promo?.codeType === "one_time" && (promo?.usesCount ?? 0) >= 1;
          if (promo && promo.isActive && !isExpired && !isUsedUp) {
            await storage.recordPromoCodeUsage(promo.id, user.id);
          }
        }

        // Send payment receipt email
        if (user.email) {
          try {
            const { sendPaymentReceiptEmail } = await import('./services/emailService.js');
            await sendPaymentReceiptEmail(user.email, {
              username: user.username,
              firstName: user.firstName || null,
              amountCents: amount,
              description: "School adult verification",
              planType: "school_verification",
              expiresAt: subscriptionExpiresAt,
              paymentDate: new Date(),
            });
          } catch (emailErr) {
            console.error("Failed to send payment receipt email:", emailErr);
          }
        }

        return res.json({ success: true, accountType: "school" });
      }

      return res.status(400).json({ error: "Unknown checkout type" });
    } catch (error: any) {
      console.error("Stripe verify session error:", error);
      res.status(500).json({ error: error.message || "Failed to verify session" });
    }
  });

  // ── Promo Codes ─────────────────────────────────────────────────────────────

  function generatePromoCode(): string {
    // 8 uppercase alphanumeric chars, no hyphen — so the SAME string is also a
    // valid Apple "custom offer code" (Apple requires 6–16 alphanumeric, no
    // separators). Ambiguous characters (0/O, 1/I) are excluded for readability.
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let code = "";
    for (let i = 0; i < 8; i++) {
      code += chars[Math.floor(Math.random() * chars.length)];
    }
    return code;
  }

  // Create promo code (admin only)
  app.post("/api/admin/promo-codes", async (req, res) => {
    try {
      if (!req.user || (req.user as any).role !== "admin") return res.status(403).json({ error: "Admin access required" });
      const { discountPercent, codeType, expiresAt, applicablePlans, duration } = req.body;
      if (!discountPercent || discountPercent < 1 || discountPercent > 100) {
        return res.status(400).json({ error: "discountPercent must be 1–100" });
      }
      if (!["one_time", "ongoing"].includes(codeType)) {
        return res.status(400).json({ error: "codeType must be one_time or ongoing" });
      }
      const appleOfferId: string | undefined =
        typeof req.body.appleOfferId === "string" && req.body.appleOfferId.trim()
          ? req.body.appleOfferId.trim()
          : undefined;

      let code: string;
      let attempts = 0;
      do {
        code = generatePromoCode();
        attempts++;
        if (attempts > 20) return res.status(500).json({ error: "Could not generate unique code" });
      } while (await storage.getPromoCodeByCode(code));

      // If the admin linked an Apple offer, mint a matching custom offer code on
      // Apple FIRST. If Apple rejects it we abort before saving, so the admin
      // never gets a DB row that silently fails on iOS.
      let appleCustomCodeId: string | null = null;
      let appleSubscriptionProductId: string | null = null;
      if (appleOfferId) {
        try {
          const asc = await import("./services/appStoreConnect.js");
          if (!asc.isAscConfigured()) {
            return res.status(400).json({ error: "App Store Connect is not configured, so Apple offer codes can't be created." });
          }
          const offers = await asc.getAllOfferCodes();
          const offer = offers.find((o) => o.id === appleOfferId);
          if (!offer) {
            return res.status(400).json({ error: "That Apple offer no longer exists in App Store Connect." });
          }
          const created = await asc.createCustomOfferCode({
            offerCodeId: appleOfferId,
            customCode: code,
            numberOfCodes: codeType === "one_time" ? 1 : 10000,
            expirationDate: expiresAt ? new Date(expiresAt).toISOString().slice(0, 10) : undefined,
          });
          appleCustomCodeId = created.id ?? null;
          appleSubscriptionProductId = offer.subscriptionProductId ?? null;
        } catch (appleErr: any) {
          console.error("Error creating Apple offer code:", appleErr?.message);
          return res.status(502).json({ error: `Apple offer code could not be created: ${appleErr?.message ?? "unknown error"}` });
        }
      }

      const promoCode = await storage.createPromoCode({
        code,
        discountPercent,
        codeType,
        isActive: true,
        expiresAt: expiresAt ? new Date(expiresAt) : undefined,
        applicablePlans: ["monthly", "annual", "both"].includes(applicablePlans) ? applicablePlans : "both",
        duration: ["once", "forever"].includes(duration) ? duration : "once",
        appleOfferId: appleOfferId ?? null,
        appleCustomCodeId,
        appleSubscriptionProductId,
        createdByUserId: (req.user as any)?.id ?? null,
      });
      res.status(201).json(promoCode);
    } catch (error) {
      console.error("Error creating promo code:", error);
      res.status(500).json({ error: "Failed to create promo code" });
    }
  });

  // List available Apple offers from App Store Connect (admin only).
  // These are the predefined promotional offers the admin set up in ASC.
  app.get("/api/admin/apple-offers", async (req, res) => {
    try {
      if (!req.user || (req.user as any).role !== "admin") return res.status(403).json({ error: "Admin access required" });
      const asc = await import("./services/appStoreConnect.js");
      if (!asc.isAscConfigured()) {
        return res.json({ configured: false, offers: [] });
      }
      const offers = await asc.getAllOfferCodes();
      res.json({ configured: true, offers });
    } catch (error: any) {
      console.error("Error fetching Apple offers:", error?.message);
      // Return 200 (not 502) so the client can distinguish "configured but App
      // Store Connect is temporarily unreachable" (show the error) from "not
      // configured at all". A non-200 here would be swallowed by the default
      // query fetcher and look identical to the not-configured case.
      res.json({ configured: true, offers: [], error: error?.message ?? "Failed to reach App Store Connect" });
    }
  });

  // List all promo codes (admin only)
  app.get("/api/admin/promo-codes", async (req, res) => {
    try {
      if (!req.user || (req.user as any).role !== "admin") return res.status(403).json({ error: "Admin access required" });
      const codes = await storage.getPromoCodes();
      res.json(codes);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch promo codes" });
    }
  });

  // Toggle active / update expiry (admin only)
  app.patch("/api/admin/promo-codes/:id", async (req, res) => {
    try {
      if (!req.user || (req.user as any).role !== "admin") return res.status(403).json({ error: "Admin access required" });
      const id = parseInt(req.params.id);
      const { isActive, expiresAt } = req.body;
      const updates: any = {};
      if (typeof isActive === "boolean") updates.isActive = isActive;
      if (expiresAt !== undefined) updates.expiresAt = expiresAt ? new Date(expiresAt) : null;
      const updated = await storage.updatePromoCode(id, updates);
      if (!updated) return res.status(404).json({ error: "Promo code not found" });
      res.json(updated);
    } catch (error) {
      res.status(500).json({ error: "Failed to update promo code" });
    }
  });

  // Delete promo code (admin only)
  app.delete("/api/admin/promo-codes/:id", async (req, res) => {
    try {
      if (!req.user || (req.user as any).role !== "admin") return res.status(403).json({ error: "Admin access required" });
      await storage.deletePromoCode(parseInt(req.params.id));
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to delete promo code" });
    }
  });

  // Share promo code via email (admin only)
  app.post("/api/admin/promo-codes/:id/share", async (req, res) => {
    try {
      if (!req.user || (req.user as any).role !== "admin") return res.status(403).json({ error: "Admin access required" });
      const id = parseInt(req.params.id);
      const { emails } = req.body;
      if (!Array.isArray(emails) || emails.length === 0) {
        return res.status(400).json({ error: "At least one email address is required" });
      }
      const validEmails = emails.map((e: string) => e.trim()).filter((e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
      if (validEmails.length === 0) {
        return res.status(400).json({ error: "No valid email addresses provided" });
      }
      const promo = await storage.getPromoCodeById(id);
      if (!promo) return res.status(404).json({ error: "Promo code not found" });
      const { sendPromoCodeEmail } = await import('./services/emailService.js');
      await sendPromoCodeEmail(validEmails, {
        code: promo.code,
        discountPercent: promo.discountPercent,
        codeType: promo.codeType,
        expiresAt: promo.expiresAt ? promo.expiresAt.toISOString() : null,
        applicablePlans: promo.applicablePlans ?? "both",
      });
      res.json({ success: true, sentTo: validEmails.length });
    } catch (error) {
      console.error("Error sharing promo code:", error);
      res.status(500).json({ error: "Failed to send email" });
    }
  });

  // Get usage records for a promo code (admin only)
  app.get("/api/admin/promo-codes/:id/usages", async (req, res) => {
    try {
      if (!req.user || (req.user as any).role !== "admin") return res.status(403).json({ error: "Admin access required" });
      const id = parseInt(req.params.id);
      const usages = await storage.getPromoCodeUsages(id);
      res.json(usages);
    } catch (error) {
      console.error("Error fetching promo code usages:", error);
      res.status(500).json({ error: "Failed to fetch usages" });
    }
  });

  // ── Apple In-App Purchase receipt validation ───────────────────────────────
  // Shared secret is set in App Store Connect → App → In-App Purchases → Shared Secret.
  // Store it as the APPLE_IAP_SHARED_SECRET environment variable.
  async function validateAppleReceipt(receiptData: string) {
    const body = JSON.stringify({
      'receipt-data': receiptData,
      ...(process.env.APPLE_IAP_SHARED_SECRET
        ? { password: process.env.APPLE_IAP_SHARED_SECRET }
        : {}),
      'exclude-old-transactions': true,
    });

    const result = await fetchAppleReceipt(body);

    if (result.status !== 0) {
      return { valid: false as const, error: `Apple receipt invalid (status ${result.status})` };
    }

    const transactions: any[] = result.latest_receipt_info ?? [];
    if (transactions.length === 0) {
      return { valid: false as const, error: 'No active subscription found in receipt' };
    }

    const latest = [...transactions].sort(
      (a, b) => parseInt(b.purchase_date_ms) - parseInt(a.purchase_date_ms),
    )[0];
    const pendingRenewal = (result.pending_renewal_info ?? [])[0];

    return {
      valid: true as const,
      expiresAt: new Date(parseInt(latest.expires_date_ms)),
      originalTransactionId: latest.original_transaction_id as string,
      productId: latest.product_id as string,
      autoRenewStatus: parseInt(pendingRenewal?.auto_renew_status ?? '1'),
    };
  }

  // POST /api/iap/apple/validate — called after a purchase or on app launch to restore
  app.post('/api/iap/apple/validate', requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const { receiptData } = req.body;
      if (!receiptData || typeof receiptData !== 'string') {
        return res.status(400).json({ error: 'receiptData (base64 string) is required' });
      }

      const result = await validateAppleReceipt(receiptData);
      if (!result.valid) {
        return res.status(400).json({ error: result.error });
      }

      const user = req.user as any;

      // Replay guard: a single store purchase may only ever activate ONE
      // account. If this receipt's original transaction is already linked to a
      // different user's family, refuse instead of unlocking a second account.
      if (result.originalTransactionId) {
        const bound = await storage.getFamilyAccountByAppleOriginalTransactionId(result.originalTransactionId);
        if (await isProofBoundToAnotherActiveUser(bound, user.id)) {
          return res.status(409).json({
            error: 'This App Store purchase is already linked to another account. Please sign in to that account to restore it, or contact support.',
            code: 'PURCHASE_ALREADY_LINKED',
          });
        }
        // Different owner here only when that owner is soft-deleted: release the
        // orphaned proof so the bind below won't violate the unique index.
        await releaseProofFromOrphan(bound, user.id, "appleOriginalTransactionId");
      }

      // Find or create the family account owned by this user
      let family = await storage.getFamilyAccountByParentId(user.id);
      if (!family) {
        family = await storage.createFamilyAccount(user.id);
      }

      // Only grant access for a non-expired subscription. A valid receipt can
      // still be expired (e.g. an old receipt replayed on app launch, or an
      // offer code that wasn't actually redeemed) — gating on expiry prevents
      // marking the account "verified" without an active subscription.
      const active = result.expiresAt > new Date();
      if (active) {
        await storage.updateFamilyAccount(family.id, {
          vpcStatus: 'verified',
          subscriptionExpiresAt: result.expiresAt,
          lastPaymentMethod: 'apple_iap',
          appleOriginalTransactionId: result.originalTransactionId,
          autoRenew: result.autoRenewStatus === 1,
        });

        // Promote account type to family_parent if needed
        if (user.accountType !== 'family_parent') {
          await storage.updateUserAccountType(user.id, 'family_parent');
        }
      }

      res.json({ success: true, active, expiresAt: result.expiresAt });
    } catch (error: any) {
      // Net for a TOCTOU race where two accounts bind the same proof at once: the
      // partial-unique index throws Postgres 23505, which we surface as the same
      // friendly 409 instead of a 500. NOTE: drizzle-orm < 0.41 propagates the raw
      // driver error (so error.code works); after a 0.41+ upgrade also check
      // error.cause?.code, since DrizzleQueryError wraps the original.
      if (error?.code === '23505') {
        return res.status(409).json({ error: 'This App Store purchase is already linked to another account.', code: 'PURCHASE_ALREADY_LINKED' });
      }
      console.error('[IAP] Apple validate error:', error);
      if (error instanceof AppleReceiptUnavailableError) {
        res.setHeader('Retry-After', '30');
        return res.status(503).json({ error: error.message, code: 'APPLE_VERIFICATION_UNAVAILABLE' });
      }
      res.status(500).json({ error: 'Receipt validation failed' });
    }
  });

  // POST /api/iap/apple/restore — re-validate the latest receipt to restore access
  // (same logic, separate endpoint for clarity)
  app.post('/api/iap/apple/restore', requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const { receiptData } = req.body;
      if (!receiptData || typeof receiptData !== 'string') {
        return res.status(400).json({ error: 'receiptData is required' });
      }

      const result = await validateAppleReceipt(receiptData);
      if (!result.valid) {
        return res.status(400).json({ error: result.error });
      }

      const user = req.user as any;
      let family = await storage.getFamilyAccountByParentId(user.id);
      if (!family) {
        return res.status(404).json({ error: 'No family account found. Please subscribe first.' });
      }

      // Replay guard: refuse if this receipt belongs to a different account.
      if (result.originalTransactionId) {
        const bound = await storage.getFamilyAccountByAppleOriginalTransactionId(result.originalTransactionId);
        if (await isProofBoundToAnotherActiveUser(bound, user.id)) {
          return res.status(409).json({
            error: 'This App Store purchase is already linked to another account.',
            code: 'PURCHASE_ALREADY_LINKED',
          });
        }
        // Different owner here only when that owner is soft-deleted: release the
        // orphaned proof so the bind below won't violate the unique index.
        await releaseProofFromOrphan(bound, user.id, "appleOriginalTransactionId");
      }

      // Only restore if the receipt is for a non-expired subscription
      if (result.expiresAt > new Date()) {
        await storage.updateFamilyAccount(family.id, {
          vpcStatus: 'verified',
          subscriptionExpiresAt: result.expiresAt,
          lastPaymentMethod: 'apple_iap',
          appleOriginalTransactionId: result.originalTransactionId,
        });
      }

      res.json({ success: true, active: result.expiresAt > new Date(), expiresAt: result.expiresAt });
    } catch (error: any) {
      if (error?.code === '23505') {
        return res.status(409).json({ error: 'This App Store purchase is already linked to another account.', code: 'PURCHASE_ALREADY_LINKED' });
      }
      console.error('[IAP] Apple restore error:', error);
      if (error instanceof AppleReceiptUnavailableError) {
        res.setHeader('Retry-After', '30');
        return res.status(503).json({ error: error.message, code: 'APPLE_VERIFICATION_UNAVAILABLE' });
      }
      res.status(500).json({ error: 'Restore failed' });
    }
  });

  // ── Google Play In-App Purchase validation ─────────────────────────────────
  // Validates a Google Play subscription purchase token via the Play Developer
  // API. Requires the GOOGLE_PLAY_SERVICE_ACCOUNT_JSON secret (returns 503 until
  // it is configured). Mirrors the Apple endpoints above.
  app.post('/api/iap/google/validate', requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const { purchaseToken } = req.body;
      if (!purchaseToken || typeof purchaseToken !== 'string') {
        return res.status(400).json({ error: 'purchaseToken is required' });
      }

      const gp = await import('./services/googlePlay.js');
      if (!gp.isGooglePlayConfigured()) {
        return res.status(503).json({ error: 'Google Play purchase validation is not configured yet.' });
      }

      const result = await gp.validateGoogleSubscription(purchaseToken);
      if (!result.valid) {
        return res.status(400).json({ error: result.error });
      }

      const user = req.user as any;

      // Replay guard: a single store purchase may only ever activate ONE
      // account. If this purchase token is already linked to a different user's
      // family, refuse instead of unlocking a second account.
      const bound = await storage.getFamilyAccountByGooglePurchaseToken(purchaseToken);
      if (await isProofBoundToAnotherActiveUser(bound, user.id)) {
        return res.status(409).json({
          error: 'This Google Play purchase is already linked to another account. Please sign in to that account to restore it, or contact support.',
          code: 'PURCHASE_ALREADY_LINKED',
        });
      }
      // Different owner here only when that owner is soft-deleted: release the
      // orphaned proof so the bind below won't violate the unique index.
      await releaseProofFromOrphan(bound, user.id, "googlePurchaseToken");

      // Find or create the family account owned by this user
      let family = await storage.getFamilyAccountByParentId(user.id);
      if (!family) {
        family = await storage.createFamilyAccount(user.id);
      }

      // Only grant access for an active (non-expired) subscription.
      const active = Boolean(result.active);
      if (active) {
        await storage.updateFamilyAccount(family.id, {
          vpcStatus: 'verified',
          subscriptionExpiresAt: result.expiresAt,
          lastPaymentMethod: 'google_play',
          googlePurchaseToken: purchaseToken,
          autoRenew: result.autoRenew ?? true,
        });

        if (user.accountType !== 'family_parent') {
          await storage.updateUserAccountType(user.id, 'family_parent');
        }
      }

      res.json({ success: true, active, expiresAt: result.expiresAt });
    } catch (error: any) {
      if (error?.code === '23505') {
        return res.status(409).json({ error: 'This Google Play purchase is already linked to another account.', code: 'PURCHASE_ALREADY_LINKED' });
      }
      console.error('[IAP] Google validate error:', error);
      res.status(500).json({ error: 'Purchase validation failed' });
    }
  });

  // POST /api/iap/google/restore — re-validate the latest purchase token
  app.post('/api/iap/google/restore', requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const { purchaseToken } = req.body;
      if (!purchaseToken || typeof purchaseToken !== 'string') {
        return res.status(400).json({ error: 'purchaseToken is required' });
      }

      const gp = await import('./services/googlePlay.js');
      if (!gp.isGooglePlayConfigured()) {
        return res.status(503).json({ error: 'Google Play purchase validation is not configured yet.' });
      }

      const result = await gp.validateGoogleSubscription(purchaseToken);
      if (!result.valid) {
        return res.status(400).json({ error: result.error });
      }

      const user = req.user as any;
      const family = await storage.getFamilyAccountByParentId(user.id);
      if (!family) {
        return res.status(404).json({ error: 'No family account found. Please subscribe first.' });
      }

      // Replay guard: refuse if this purchase token belongs to a different account.
      const bound = await storage.getFamilyAccountByGooglePurchaseToken(purchaseToken);
      if (await isProofBoundToAnotherActiveUser(bound, user.id)) {
        return res.status(409).json({
          error: 'This Google Play purchase is already linked to another account.',
          code: 'PURCHASE_ALREADY_LINKED',
        });
      }
      // Different owner here only when that owner is soft-deleted: release the
      // orphaned proof so the bind below won't violate the unique index.
      await releaseProofFromOrphan(bound, user.id, "googlePurchaseToken");

      if (result.active) {
        await storage.updateFamilyAccount(family.id, {
          vpcStatus: 'verified',
          subscriptionExpiresAt: result.expiresAt,
          lastPaymentMethod: 'google_play',
          googlePurchaseToken: purchaseToken,
          autoRenew: result.autoRenew ?? true,
        });
      }

      res.json({ success: true, active: Boolean(result.active), expiresAt: result.expiresAt });
    } catch (error: any) {
      if (error?.code === '23505') {
        return res.status(409).json({ error: 'This Google Play purchase is already linked to another account.', code: 'PURCHASE_ALREADY_LINKED' });
      }
      console.error('[IAP] Google restore error:', error);
      res.status(500).json({ error: 'Restore failed' });
    }
  });

  // Validate a promo code (any authenticated user, used at checkout)
  app.post("/api/promo-codes/validate", requireAuthAndRejectLegacyGuest, async (req, res) => {
    try {
      const { code } = req.body;
      if (!code) return res.status(400).json({ error: "Code is required" });
      const promo = await storage.getPromoCodeByCode(code.trim());
      if (!promo) return res.status(404).json({ error: "Code not found" });
      if (!promo.isActive) return res.status(400).json({ error: "This code has been disabled" });
      if (promo.expiresAt && new Date(promo.expiresAt) < new Date()) return res.status(400).json({ error: "This code has expired" });
      if (promo.codeType === "one_time" && promo.usesCount >= 1) return res.status(400).json({ error: "This code has already been used" });
      res.json({ valid: true, discountPercent: promo.discountPercent, codeType: promo.codeType, code: promo.code, applicablePlans: promo.applicablePlans ?? "both", duration: promo.duration ?? "once" });
    } catch (error) {
      res.status(500).json({ error: "Failed to validate promo code" });
    }
  });

  const httpServer = createServer(app);
  return httpServer;
}
