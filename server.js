// server.js
import express from "express";
import dotenv from "dotenv";
import { fileURLToPath } from "url";
import fs from "fs";
import path from "path";
import { securityHeaders, cspReportRouter } from "./middleware/csp.js";
import compression from "compression";
import crypto from "crypto";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";

import logToFile from "./logger.js";
import connectDB from "./config/db.js";
import errorHandler from "./middleware/errorHandler.js";
import rateLimit from "express-rate-limit";

// Models
import User from "./models/User.js";
import TireOption from "./models/TireOption.js";
import VehicleNote, { MODIFICATION_OPTIONS } from "./models/VehicleNote.js";
import VehicleFavorite from "./models/VehicleFavorite.js";
import Customer from "./models/Customer.js";
import SavedComparison from "./models/SavedComparison.js";
import VehicleLookup from "./models/VehicleLookup.js";
import VehicleLookupYear from "./models/VehicleLookupYear.js";
import VehicleLookupMake from "./models/VehicleLookupMake.js";
import Role from "./models/Role.js";
import AppGuide from "./models/AppGuide.js";
import RecentActivity from "./models/RecentActivity.js";
import OeTireSize from "./models/OeTireSize.js";
import RevokedToken from "./models/RevokedToken.js";

// Middleware
import { requireAuth, requirePermission, requireAnyPermission, requireAnyPage, loadAccess, hasPermission } from "./middleware/auth.js";
import { rejectOperatorKeys, ensureBody } from "./middleware/sanitize.js";
import { NAV_PAGES, ALL_PERMISSION_KEYS, HIDDEN_PAGE_KEYS, HIDDEN_ELEMENT_KEYS, sanitizePermissions } from "./config/permissionCatalog.js";
import { signToken } from "./utils/jwt.js";
import { cached, invalidatePrefix, connectCache } from "./config/redis.js";
import { tireToleranceLimits } from "./utils/tireMath.js";
import { parseCsv, toCsv } from "./utils/csv.js";
import { isValidModelYear, modelYearProblem } from "./utils/modelYear.js";
import { parseCustomerInput } from "./utils/customerFields.js";
import { upsertOeTireSize } from "./utils/oeTireSizeService.js";
import { keysetPage, suggest, pageRoute, parseLimit, cleanQuery, cleanString } from "./utils/pagination.js";
import { queryTerms } from "./utils/searchTokens.js";
import { storeImage, uploadRoot } from "./utils/vehicleImageStore.js";
import { collectImagePaths, deleteUnreferencedImages } from "./utils/vehicleNoteImages.js";
import { importOeTireSizeWorkbook, buildOeTireSizeWorkbook, fetchAllOeTireSizesForExport } from "./utils/oeTireSizeExcel.js";
// Background saving for Vehicle Notes (Redis + BullMQ worker + WebSocket).
import { getQueue, isRedisReady, closeQueue, publishPermissionEvent } from "./config/queue.js";
import { enqueueVehicleNoteSave, getVehicleNoteSaveStatus } from "./queues/vehicleNoteQueue.js";
import { startVehicleNoteWorker } from "./workers/vehicleNoteWorker.js";
import { attachSocketServer, issueWsTicket } from "./realtime/socketServer.js";
import {
    normalizeSpec,
    pickVehicleInput,
    validateVehicleInput,
    pickUser,
    saveVehicleNote,
    cleanClientRef,
    vehicleIdFromClientRef,
} from "./services/vehicleNoteSaveService.js";
import {
    importVehicleLookupWorkbook,
    buildVehicleLookupWorkbook,
    quickAddVehicleLookup,
    quickAddVehicleLookupYear,
    addVehicleLookupMake,
    deleteVehicleLookupMake,
    deleteVehicleLookupModel,
    deleteVehicleLookupType,
    deleteVehicleLookupYear,
    isLookupOptionKind,
    normalizeLookupOptionValue,
    listVehicleLookupOptions,
    quickAddVehicleLookupOption,
    deleteVehicleLookupOption,
    seedVehicleLookupOptionsIfEmpty,
    seedVehicleLookupOptionsFromNotes,
} from "./utils/vehicleLookupImporter.js";

dotenv.config({ debug: true });

const app = express();
const PORT = process.env.PORT || 3000;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

app.use(compression());
// helmet's standard security headers + a strict Content-Security-Policy for the
// API (see middleware/csp.js; CSP_ENABLED / CSP_REPORT_ONLY / CSP_REPORT_URI in .env).
app.use(securityHeaders());

// CORS is opt-in: unset CORS_ORIGINS (the default) keeps the current
// same-origin-only behavior exactly as before. Set a comma-separated list
// in .env to allow specific browser origins (e.g. a separate marketing site
// or a mobile shell) without touching this file again.
const corsOrigins = (process.env.CORS_ORIGINS || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
if (corsOrigins.length > 0) {
    const cors = (await import("cors")).default;
    // exposedHeaders: ["x-refresh-token"] // part of the disabled automatic token refresh system
    app.use(cors({ origin: corsOrigins, credentials: true }));
}

// Request logger middleware. Registered BEFORE express.json() on purpose: it
// used to sit after it, so a request whose body was still uploading (or got cut
// off) never produced a START line, which made a failing save look like the
// request never arrived. Also logs aborted uploads.
app.use((req, res, next) => {
    const start = Date.now();
    const route = `${req.method} ${req.originalUrl}`;
    logToFile(`[API] START ${route}`);

    res.on("finish", () => {
        const duration = Date.now() - start;
        const msg = `[API] END   ${route} - ${res.statusCode} (${duration}ms)`;
        logToFile(msg);
    });
    res.on("close", () => {
        if (!res.writableFinished) logToFile(`[API] ABORT ${route} - client closed the connection after ${Date.now() - start}ms`);
    });
    next();
});

// NOTE: the JSON body parser (50 MB, for photo uploads) and the /uploads static
// files are deliberately NOT registered here. They are mounted further down,
// AFTER the authentication gate (see "MOUNT ROUTERS"), so an anonymous caller can
// neither make the server buffer a 50 MB body nor fetch a vehicle photo.
app.set('trust proxy', 1);

// General API-wide rate limit (defense in depth alongside the stricter
// auth-only limiter below).
const apiLimiter = rateLimit({
    windowMs: Number(process.env.API_RATE_LIMIT_WINDOW_MS) || 60 * 1000,
    max: Number(process.env.API_RATE_LIMIT_MAX) || 300,
    standardHeaders: true,
    legacyHeaders: false,
});
app.use(apiLimiter);


const initializeApp = async () => {
    await connectDB();
    // First start after the Submodel / Tire size / Wheel offset dropdowns were added:
    // fill them from the vehicle notes that already exist. Never blocks startup.
    try {
        const seeded = await seedVehicleLookupOptionsIfEmpty();
        if (seeded > 0) logToFile(`[VehicleLookup] ✅ Seeded ${seeded} submodel / tire size / wheel offset value(s) from existing vehicle notes`);
    } catch (error) {
        logToFile(`[VehicleLookup] ⚠️ Couldn't seed the dropdown lists: ${error.message}`);
    }
    try {
        await User.createIndexes();
        logToFile(`[DB] ✅ User unique indexes verified/created`);
        await RevokedToken.createIndexes();
        logToFile(`[DB] ✅ RevokedToken indexes verified/created`);

        if (typeof updateScraperConfigFile === 'function') {
            await updateScraperConfigFile();
        }
        if (typeof startScraper === 'function') {
            startScraper();
        }
    } catch (error) {
        logToFile(`[App] ❌ Failed during initialization: ${error.message}`);
        process.exit(1);
    }
};

app.get("/health", (req, res) => {
    res.json({
        ok: true,
        uptime: process.uptime(),
    });
});

// ==========================================
// ROUTER DEFINITIONS
// ==========================================

// --- Auth Routes ---
const authRouter = express.Router();
const authLimiter = rateLimit({
    windowMs: Number(process.env.AUTH_RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000,
    max: Number(process.env.AUTH_RATE_LIMIT_MAX) || 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: "Too many attempts. Please try again in a few minutes." },
});
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Compared against when a login names an unknown email, so "no such account" and
// "wrong password" take the same time and can't be told apart by timing.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync("not-a-real-password", 10);
const isString = (v) => typeof v === "string";

authRouter.post("/register", authLimiter, async (req, res, next) => {
    try {
        const { name, email, password } = req.body;

        if (!isString(name) || !isString(email) || !isString(password) || !name.trim() || !email || !password) {
            return res.status(400).json({ message: "Name, email and password are required." });
        }
        if (!EMAIL_RE.test(email)) {
            return res.status(400).json({ message: "Enter a valid email address." });
        }
        if (password.length < 8) {
            return res.status(400).json({ message: "Password must be at least 8 characters." });
        }

        const existing = await User.findOne({ email: email.toLowerCase() });
        if (existing) {
            return res.status(409).json({ message: "An account with that email already exists." });
        }

        const user = await User.create({ name, email, password, role: "guest" });
        const token = signToken({
            _id: user._id,
            name: user.name,
            email: user.email,
            role: user.role
        });
        res.status(201).json({ token });
    } catch (err) {
        next(err);
    }
});

// --- Forgot password ---
// Issues a short-lived, single-use reset token. Only a hash of the token is
// stored on the user document; the raw token only ever exists in the email
// link (or, if no SMTP transport is configured, in the server log) so it
// can't be replayed from a database dump alone.
const RESET_TOKEN_EXPIRES_MS = Number(process.env.RESET_PASSWORD_EXPIRES_MS) || 60 * 60 * 1000; // 1 hour
const hashResetToken = (token) => crypto.createHash("sha256").update(token).digest("hex");

authRouter.post("/forgot-password", authLimiter, async (req, res, next) => {
    try {
        const { email } = req.body;
        if (!isString(email) || !EMAIL_RE.test(email)) {
            return res.status(400).json({ message: "Enter a valid email address." });
        }

        const user = await User.findOne({ email: email.toLowerCase() });
        // Always return the same response whether or not the account exists,
        // so this endpoint can't be used to enumerate registered emails.
        if (user) {
            const rawToken = crypto.randomBytes(32).toString("hex");
            user.resetPasswordTokenHash = hashResetToken(rawToken);
            user.resetPasswordExpires = new Date(Date.now() + RESET_TOKEN_EXPIRES_MS);
            await user.save();

            const resetUrl = `${process.env.CLIENT_APP_URL || ""}/reset-password?token=${rawToken}&email=${encodeURIComponent(user.email)}`;

            if (process.env.SMTP_HOST) {
                try {
                    const nodemailer = await import("nodemailer");
                    const transporter = nodemailer.default.createTransport({
                        host: process.env.SMTP_HOST,
                        port: Number(process.env.SMTP_PORT) || 587,
                        secure: process.env.SMTP_SECURE === "true",
                        auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
                    });
                    await transporter.sendMail({
                        from: process.env.SMTP_FROM || "no-reply@extremewheel.app",
                        to: user.email,
                        subject: "Reset your ExtremeWheel password",
                        text: `Reset your password: ${resetUrl}\n\nThis link expires in ${Math.round(RESET_TOKEN_EXPIRES_MS / 60000)} minutes. If you didn't request this, you can ignore this email.`,
                    });
                } catch (mailErr) {
                    // Never let an email-transport failure block the response or
                    // leak whether the account exists; just log it server-side.
                    console.error("[forgot-password] email send failed:", mailErr.message);
                    logToFile?.(`[forgot-password] email send failed for ${user.email}: ${mailErr.message}`);
                }
            } else {
                // Dev/staff fallback with no SMTP configured — the link is
                // logged server-side rather than silently dropped.
                console.log(`[forgot-password] SMTP not configured. Reset link for ${user.email}: ${resetUrl}`);
            }
        }

        res.json({ message: "If an account exists for that email, a reset link has been sent." });
    } catch (err) { next(err); }
});

authRouter.post("/reset-password", authLimiter, async (req, res, next) => {
    try {
        const { email, token, password } = req.body;
        if (!isString(email) || !isString(token) || !isString(password) || !email || !token || !password) {
            return res.status(400).json({ message: "Email, token and new password are required." });
        }
        if (password.length < 8) {
            return res.status(400).json({ message: "Password must be at least 8 characters." });
        }

        const user = await User.findOne({ email: email.toLowerCase() }).select("+resetPasswordTokenHash +resetPasswordExpires");
        if (!user || !user.resetPasswordTokenHash || !user.resetPasswordExpires) {
            return res.status(400).json({ message: "This reset link is invalid or has expired." });
        }
        if (user.resetPasswordExpires.getTime() < Date.now()) {
            return res.status(400).json({ message: "This reset link is invalid or has expired." });
        }
        if (hashResetToken(token) !== user.resetPasswordTokenHash) {
            return res.status(400).json({ message: "This reset link is invalid or has expired." });
        }

        user.password = password; // re-hashed by the pre-save hook
        user.resetPasswordTokenHash = undefined;
        user.resetPasswordExpires = undefined;
        await user.save();
        // The pre-save hook just revoked every older token; sign those devices out now.
        publishPermissionEvent("session-revoked", user._id);

        res.json({ message: "Password updated. You can now sign in." });
    } catch (err) { next(err); }
});

authRouter.post("/login", authLimiter, async (req, res, next) => {
    try {
        const { email, password } = req.body;

        if (!isString(email) || !isString(password) || !email || !password) {
            return res.status(400).json({ message: "Email and password are required." });
        }

        const user = await User.findOne({ email: email.toLowerCase() }).select("+password");
        if (!user) {
            await bcrypt.compare(password, DUMMY_PASSWORD_HASH); // equalise timing, see above
            return res.status(401).json({ message: "Invalid email or password." });
        }

        const valid = await user.comparePassword(password);
        if (!valid) {
            return res.status(401).json({ message: "Invalid email or password." });
        }

        const token = signToken({
            _id: user._id,
            name: user.name,
            email: user.email,
            role: user.role
        });

        // Return ONLY the token. No user object.
        res.json({ token });
    } catch (err) {
        next(err);
    }
});

/*
 * ============================================================
 * SILENT REFRESH ENDPOINT - TEMPORARILY DISABLED
 * ============================================================
 *
 * Keeping the route here for future use.
 *
 * Because requireAuth succeeded, the current token was valid, and this
 * simply issued a fresh one to extend the session (paired with the
 * client's heartbeat + the sliding-session logic in middleware/auth.js).
 */

/*
authRouter.post("/refresh", requireAuth, async (req, res, next) => {
    try {
        const token = signToken({
            _id: req.user._id,
            name: req.user.name,
            email: req.user.email,
            role: req.user.role
        });

        res.json({ token });
    } catch (err) {
        next(err);
    }
});
*/

authRouter.get("/me", requireAuth, async (req, res) => {
    const { name, email, role } = req.user;
    res.json({ user: { name, email, role } });
});

// Logout: marks THIS token as dead on the server, so a copy of it can never be reused.
// Other devices / other logins of the same user are not affected.
authRouter.post("/logout", requireAuth, async (req, res, next) => {
    try {
        const { jti, exp } = req.auth || {};
        if (jti && exp) {
            await RevokedToken.updateOne(
                { jti },
                { $setOnInsert: { expiresAt: new Date(exp * 1000) } },
                { upsert: true }
            );
        }
        res.json({ message: "Logged out." });
    } catch (err) { next(err); }
});

// --- User Routes ---
const userRouter = express.Router();
userRouter.use(requireAuth, requirePermission("user-management"));

userRouter.get("/", requireAuth, async (req, res, next) => {
    try {
        const users = await User.find().sort({ createdAt: -1 });
        res.json({ users });
    } catch (err) { next(err); }
});

// Paginated + searchable list for the Users tab (cursor based — see
// utils/pagination.js). The permissions screen still uses GET / above.
//   GET /users/page?q=&limit=10&cursor=...
userRouter.get("/page", pageRoute(async (req, res) => {
    const result = await keysetPage({
        Model: User,
        scope: "users",
        userId: req.user._id,
        q: cleanQuery(req.query.q),
        exact: parseExact(req.query.exact),
        limit: parseLimit(req.query.limit),
        cursor: typeof req.query.cursor === "string" ? req.query.cursor : undefined,
        select: "name email role createdAt", // the table needs nothing else (no permissions array, no password)
        withTotal: true,
    });
    res.json(result);
}));

// Type-ahead for the search box: GET /users/suggest?q=jo
userRouter.get("/suggest", pageRoute(async (req, res) => {
    const suggestions = await suggest({
        Model: User,
        q: cleanQuery(req.query.q),
        select: "name email",
        candidates: (u) => [
            { text: u.name, kind: "name" },
            { text: u.email, kind: "email" },
        ],
    });
    res.set("Cache-Control", "private, max-age=30");
    res.json({ suggestions });
}));

// --- Admin-account protection ---------------------------------------------
// "user-management" is an ordinary, grantable permission, but an admin account
// is the master account: it passes EVERY permission check. So holding
// user-management must never be a way to become, create, edit, take over or
// delete an admin — otherwise anyone granted it could promote themselves (or a
// friend) to admin, or reset an admin's password and sign in as them.
//   - only an admin may create an admin, make someone an admin, or touch an
//     existing admin account (edit, reset password, change email, delete)
//   - nobody can change their own role
//   - the last remaining admin can't be demoted or deleted (no lock-out)
const ROLES = ["admin", "staff", "guest"]; // keep in step with the enum in models/User.js
const ADMIN_ONLY_MESSAGE = "Only an admin can create, change or delete admin accounts.";
const actorIsAdmin = (req) => req.user.role === "admin";
const otherAdminsExist = async (excludeId) =>
    (await User.countDocuments({ role: "admin", _id: { $ne: excludeId } })) > 0;

userRouter.post("/", requireAuth, async (req, res, next) => {
    try {
        const { name, email, password, role } = req.body;
        if (!isString(name) || !isString(email) || !isString(password) || !name.trim() || !email.trim() || !password) {
            return res.status(400).json({ message: "Name, email and password are required." });
        }
        if (!EMAIL_RE.test(email)) {
            return res.status(400).json({ message: "Enter a valid email address." });
        }
        const newRole = role || "guest";
        if (!isString(newRole) || !ROLES.includes(newRole)) {
            return res.status(400).json({ message: "Invalid role." });
        }
        if (newRole === "admin" && !actorIsAdmin(req)) {
            return res.status(403).json({ message: ADMIN_ONLY_MESSAGE });
        }
        const existing = await User.findOne({ email: email.toLowerCase() });
        if (existing) {
            return res.status(409).json({ message: "An account with that email already exists." });
        }
        const user = await User.create({ name, email, password, role: newRole, createdBy: req.user._id });
        res.status(201).json({ user });
    } catch (err) { next(err); }
});

userRouter.put("/:id", requireAuth, async (req, res, next) => {
    try {
        const { name, email, role, password } = req.body;
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(404).json({ message: "User not found." });
        }
        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ message: "User not found." });

        // Non-admins can't touch an admin account at all (edit, password reset, email change…).
        if (user.role === "admin" && !actorIsAdmin(req)) {
            return res.status(403).json({ message: ADMIN_ONLY_MESSAGE });
        }

        if (role) {
            if (!isString(role) || !ROLES.includes(role)) {
                return res.status(400).json({ message: "Invalid role." });
            }
            if (role !== user.role) {
                if (role === "admin" && !actorIsAdmin(req)) {
                    return res.status(403).json({ message: ADMIN_ONLY_MESSAGE });
                }
                if (String(user._id) === String(req.user._id)) {
                    return res.status(400).json({ message: "You can't change your own role." });
                }
                if (user.role === "admin" && !(await otherAdminsExist(user._id))) {
                    return res.status(400).json({ message: "At least one admin account must remain." });
                }
            }
        }
        if (name !== undefined && name !== null && !isString(name)) {
            return res.status(400).json({ message: "Invalid name." });
        }
        if (password !== undefined && password !== null && password !== "" && !isString(password)) {
            return res.status(400).json({ message: "Invalid password." });
        }

        // Permissions belong to the email address. If the email changes, this
        // may be a different person (or a reassigned mailbox), so whatever the
        // old address was granted is wiped and an admin has to grant access
        // again for the new one.
        let permissionsReset = false;
        if (typeof email === "string" && email.trim()) {
            const nextEmail = email.trim().toLowerCase();
            if (!EMAIL_RE.test(nextEmail)) {
                return res.status(400).json({ message: "Enter a valid email address." });
            }
            if (nextEmail !== user.email) {
                const taken = await User.exists({ email: nextEmail, _id: { $ne: user._id } });
                if (taken) return res.status(409).json({ message: "An account with that email already exists." });
                permissionsReset = (user.permissions || []).length > 0;
                user.email = nextEmail;
                user.permissions = [];
            }
        }

        if (name) user.name = name;
        if (role) user.role = role;
        if (password) user.password = password;
        // Same condition the User model's pre-save hook uses to revoke old tokens.
        const sessionsRevoked = user.isModified("password") || user.isModified("email") || user.isModified("role");
        await user.save();
        // Push to that user's open browsers (fire-and-forget: the save above is the truth).
        publishPermissionEvent(sessionsRevoked ? "session-revoked" : "permissions-changed", user._id);
        res.json({ user, permissionsReset });
    } catch (err) { next(err); }
});

userRouter.delete("/:id", requireAuth, async (req, res, next) => {
    try {
        const loggedInUserId = req.user?._id || req.user?.id;

        if (!loggedInUserId) {
            return res.status(401).json({ message: "Authentication required or user data malformed." });
        }

        if (req.params.id === loggedInUserId.toString()) {
            return res.status(400).json({ message: "You can't delete your own account while signed in." });
        }
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(404).json({ message: "User not found." });
        }

        const target = await User.findById(req.params.id).select("role");
        if (!target) {
            return res.status(404).json({ message: "User not found." });
        }
        if (target.role === "admin") {
            if (!actorIsAdmin(req)) return res.status(403).json({ message: ADMIN_ONLY_MESSAGE });
            if (!(await otherAdminsExist(target._id))) {
                return res.status(400).json({ message: "At least one admin account must remain." });
            }
        }

        await User.findByIdAndDelete(target._id);
        publishPermissionEvent("session-revoked", target._id);
        res.json({ success: true });
    } catch (err) {
        next(err);
    }
});

// --- Permission Routes ---
// Access is granted PER USER, keyed by the user's unique email, and stored on
// the User document (keys live in config/permissionCatalog.js). There is no
// role-based matrix any more; the only role rule left is that an admin account
// always has everything.
const permissionRouter = express.Router();

// The signed-in user's own grants — what the client uses to decide which pages,
// dashboard tiles and buttons to show. Read fresh from the database, so a
// change an admin just made applies without the user having to sign in again.
permissionRouter.get("/me", requireAuth, async (req, res, next) => {
    try {
        const access = await loadAccess(req);
        if (!access) {
            return res.status(401).json({ message: "Not authorized, this account no longer exists." });
        }
        // Per-user data: never storable by a shared cache. "no-cache" still lets the
        // browser keep a copy and revalidate it (Express adds the ETag), so a
        // refetch that finds nothing changed costs a 304, not a body.
        res.set("Cache-Control", "private, no-cache");
        res.vary("Authorization");
        res.json({
            email: access.email,
            isAdmin: access.isAdmin,
            permissions: access.isAdmin ? ALL_PERMISSION_KEYS : [...access.permissions],
        });
    } catch (err) { next(err); }
});

// Replace one user's grants. The body must name the email the admin was looking
// at: permissions are granted to an email address, so if that user's email was
// changed in the meantime (which resets their permissions) the save is refused
// rather than silently granting access to whoever holds the account now.
permissionRouter.put("/users/:id", requireAuth, requirePermission("user-management"), async (req, res, next) => {
    try {
        const { email, permissions } = req.body;

        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(404).json({ message: "User not found." });
        }
        if (typeof email !== "string" || !email.trim()) {
            return res.status(400).json({ message: "email is required — permissions are granted to an email address." });
        }
        if (!Array.isArray(permissions)) {
            return res.status(400).json({ message: "permissions must be an array of permission keys." });
        }

        const normalizedEmail = email.trim().toLowerCase();
        const existing = await User.findById(req.params.id).select("email role permissions");
        if (!existing) return res.status(404).json({ message: "User not found." });
        if (existing.role === "admin") {
            return res.status(400).json({ message: "Admin accounts always have full access." });
        }
        if (existing.email !== normalizedEmail) {
            return res.status(409).json({ message: "This user's email has changed. Reload the page and review their access again." });
        }

        // Grants for pages that are hidden from the permissions screen are not
        // editable there, so keep whatever the user already holds.
        const keptHidden = (existing.permissions || []).filter((k) => HIDDEN_PAGE_KEYS.includes(k) || HIDDEN_ELEMENT_KEYS.includes(k));
        const next = sanitizePermissions([...permissions, ...keptHidden]);

        // Matching on the email in the filter makes the check above atomic: if
        // the email changed between the read and this write, nothing is saved.
        const updated = await User.findOneAndUpdate(
            { _id: existing._id, email: normalizedEmail },
            { $set: { permissions: next } },
            { new: true }
        ).select("name email role permissions");
        if (!updated) {
            return res.status(409).json({ message: "This user's email has changed. Reload the page and review their access again." });
        }

        // Tell that person's open browsers to re-read their access right now.
        publishPermissionEvent("permissions-changed", updated._id);

        res.json({
            user: { _id: updated._id, name: updated.name, email: updated.email, role: updated.role, permissions: updated.permissions },
        });
    } catch (err) { next(err); }
});

// --- Vehicle Notes Routes ---
const vehicleNoteRouter = express.Router();
vehicleNoteRouter.use(requireAuth, requirePermission("vehicle-notes"));

// Customer name / email / phone are personal data, so — like the internal staff
// notes — they are only ever sent to staff and admin. Everyone else gets the
// vehicle without its customer.
const canViewCustomers = (req) => req.user.role === "staff" || req.user.role === "admin";

vehicleNoteRouter.get("/", requireAuth, async (req, res, next) => {
    try {
        let query = VehicleNote.find().sort({ createdAt: -1 });
        query = canViewCustomers(req)
            ? query.populate("customer", "fullName email phone")
            : query.select("-customer");
        const vehicles = await query;
        res.json({ vehicles });
    } catch (err) { next(err); }
});

// --- Search / filter helpers shared by the paginated lists below --------------
// (Vehicle Notes, Saved Comparisons, Tire Size Option.)

// Ids of the customers whose name matches the search box (staff / admin only —
// everyone else can't search by customer). Uses the multikey prefix index on
// Customer.searchTokens, so it stays cheap however many customers there are.
async function matchingCustomerIds(req, q, exact = false) {
    if (!canViewCustomers(req)) return [];
    const terms = queryTerms(q, { exact });
    if (!terms.length) return [];
    const rows = await Customer.find({ searchTokens: { $all: terms } }).select("_id").limit(200).lean();
    return rows.map((r) => r._id);
}

async function customerSuggestions(q) {
    const terms = queryTerms(q);
    if (!terms.length) return [];
    const rows = await Customer.find({ searchTokens: { $all: terms } }).select("fullName").limit(5).lean();
    return rows.map((c) => ({ text: c.fullName, kind: "customer" }));
}

// "1" when the search text came from clicking a suggestion: match whole words
// ("Customer Name 2" must not also return "Customer Name 20"), not prefixes.
const parseExact = (raw) => raw === "1";

// Year is stored as free text; a 4-digit value is what the Year filters offer.
const parseYearParam = (raw) => (/^\d{4}$/.test(cleanString(raw)) ? cleanString(raw) : "");

// Which stored field each kind of suggestion (see /suggest below) points at.
// "customer" is handled separately (applyCustomerPick): it is a lookup, not a field.
const PICK_FIELDS = { vehicle: "name", make: "make", model: "model", submodel: "submodel", year: "year", accessory: "accessories" };
// Most accessories one filter request can carry (cleanString() caps the whole value at 120 characters anyway).
const ACCESSORY_FILTER_MAX = 10;

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// "equals this text", ignoring case and surrounding spaces.
const exactMatch = (text) => ({ $regex: `^\\s*${escapeRegex(text.trim())}\\s*$`, $options: "i" });

// Adds "<field> equals <text>" (case-insensitive, surrounding spaces ignored)
// to a filter object from vehicleListFilters(). The Make / Model dropdowns and
// the Year range may already constrain the same field — that's combined (AND)
// rather than overwritten.
function applyPickFilter(filters, field, text) {
    const wanted = text.trim();
    if (field === "year") {
        filters.year = { ...(filters.year || {}), $eq: wanted };
    } else if (field === "accessories") {
        // A picked accessory suggestion ADDS to whatever the accessory filter already requires.
        const already = filters.accessories?.$all || [];
        filters.accessories = { $all: [...already, exactMatch(wanted)] };
    } else if (typeof filters[field] === "string" && filters[field].trim().toLowerCase() !== wanted.toLowerCase()) {
        filters[field] = { $in: [] }; // dropdown says one make, suggestion another: nothing matches
    } else {
        filters[field] = exactMatch(wanted);
    }
}

// A picked customer suggestion: the vehicles of the customer(s) with exactly
// that name (two customers can share a name — then both count, as the
// suggestion looked identical). The word search used before also matched
// "John Smith Jr" and "Smith John", and — when the customer had no vehicles —
// fell through to a loose text search that listed unrelated vehicles.
async function applyCustomerPick(filters, text) {
    const rows = await Customer.find({ fullName: exactMatch(text) }).select("_id").limit(200).lean();
    let ids = rows.map((r) => r._id);
    if (typeof filters.customer === "string") ids = ids.filter((id) => String(id) === filters.customer);
    filters.customer = { $in: ids };
}

// Make / Model / Modification / Year-range filters (plus Type and Customer,
// which the page no longer offers but the API still understands), as the raw
// params (these seal into the cursor) and the equivalent MongoDB filter.
function vehicleListFilters(query, req) {
    const params = {};
    const filters = {};
    for (const key of ["make", "model", "type"]) {
        const value = cleanString(query[key]);
        if (value) { params[key] = value; filters[key] = value; }
    }
    const customer = cleanString(query.customer);
    if (customer && canViewCustomers(req) && mongoose.isValidObjectId(customer)) {
        params.customer = customer;
        filters.customer = customer;
    }
    // Modification checkboxes (?modification=lifted,lowered): a vehicle matches
    // when it has ANY of the ticked choices. Unknown values are ignored.
    const modification = [...new Set(cleanString(query.modification).toLowerCase().split(",").map((v) => v.trim()))]
        .filter((v) => MODIFICATION_OPTIONS.includes(v));
    if (modification.length) {
        params.modification = modification.join(",");
        filters.modification = { $in: modification };
    }
    // Accessories multi-select (?accessories=Bull Bar,Winch): a vehicle matches when it
    // has EVERY ticked accessory, so each extra choice narrows the list (unlike the
    // Modification boxes, where a vehicle has at most one or two of the choices).
    // Names never contain commas (see normalizeLookupOptionValue), so a comma is a safe separator.
    const rawAccessories = typeof query.accessories === "string" ? query.accessories.slice(0, ACCESSORY_FILTER_MAX * 70) : "";
    const accessories = [...new Map(
        rawAccessories
            .split(",")
            .map((v) => normalizeLookupOptionValue("accessory", v))
            .filter(Boolean)
            .map((v) => [v.toLowerCase(), v])
    ).values()].slice(0, ACCESSORY_FILTER_MAX);
    if (accessories.length) {
        params.accessories = accessories.join(",");
        filters.accessories = { $all: accessories };
    }
    const yearFrom = parseYearParam(query.yearFrom);
    const yearTo = parseYearParam(query.yearTo);
    if (yearFrom || yearTo) {
        params.yearFrom = yearFrom;
        params.yearTo = yearTo;
        filters.year = { ...(yearFrom && { $gte: yearFrom }), ...(yearTo && { $lte: yearTo }) };
    }
    return { params, filters };
}

// --- Favorites ---------------------------------------------------------------
// Each user marks their own favorite vehicles (models/VehicleFavorite.js, saved in
// MongoDB — no cookie / session / localStorage). The list shows a user's favorites
// first, then everything else, each group newest first.
const FAVORITES_MAX = 1000; // keeps the "favorites first" lookup small and fast

const favoriteVehicleIds = async (userId) => {
    const rows = await VehicleFavorite.find({ user: userId }).sort({ createdAt: -1 }).limit(FAVORITES_MAX).select("vehicle").lean();
    return rows.map((r) => r.vehicle);
};

// Paginated + searchable vehicle list (cursor based — see utils/pagination.js).
// GET /vehicle-notes/page?q=&make=&model=&type=&customer=&yearFrom=&yearTo=&limit=10&cursor=...
// Must stay above GET /:id so "page" isn't read as a vehicle id.
vehicleNoteRouter.get("/page", pageRoute(async (req, res) => {
    let q = cleanQuery(req.query.q);
    const { params, filters } = vehicleListFilters(req.query, req);
    let exact = parseExact(req.query.exact);

    // The search text came from clicking ONE suggestion (&pick=vehicle|make|
    // model|year). Show exactly what was clicked: a field-level match on that
    // one field, instead of the word search below, which looks at name + make +
    // model + type + year + customer together and so also returned vehicles
    // that merely share words with the suggestion (e.g. clicking the vehicle
    // "Ford Transit 350" also listed a van named "Fleet 3" whose make/model
    // happen to be Ford / Transit 350).
    const pickKind = exact && q ? String(req.query.pick || "") : "";
    const pickField = PICK_FIELDS[pickKind];
    // HIDDEN: picking a customer suggestion (customer search is switched off).
    // if (pickField || (pickKind === "customer" && canViewCustomers(req))) {
    if (pickField) {
        applyPickFilter(filters, pickField, q);
        // else await applyCustomerPick(filters, q);
        params.pick = pickKind;
        params.pickText = q; // seals into the cursor, so page 2 keeps the same filter
        q = "";
        exact = false;
    }
    // HIDDEN: searching by customer name is switched off (the Customer field is
    // hidden on the page). To bring it back, restore the next line and the
    // customer suggestions in /suggest below.
    // const customerIds = await matchingCustomerIds(req, q, exact);
    const customerIds = [];
    const staff = canViewCustomers(req);
    const favoriteIds = await favoriteVehicleIds(req.user._id);
    const favoriteSet = new Set(favoriteIds.map(String));
    const result = await keysetPage({
        Model: VehicleNote,
        scope: "vehicle-notes",
        pinnedIds: favoriteIds, // this user's favorites come first
        userId: req.user._id,
        q,
        exact,
        params,
        filters,
        searchAlso: customerIds.length ? [{ customer: { $in: customerIds } }] : [],
        limit: parseLimit(req.query.limit),
        cursor: typeof req.query.cursor === "string" ? req.query.cursor : undefined,
        select: staff ? undefined : "-customer",
        populate: staff ? [["customer", "fullName email phone"]] : [],
        withTotal: true,
    });
    result.items = result.items.map((v) => ({ ...v, isFavorite: favoriteSet.has(String(v._id)) }));
    res.json(result);
}));

// Type-ahead for the search box: GET /vehicle-notes/suggest?q=toy
vehicleNoteRouter.get("/suggest", pageRoute(async (req, res) => {
    const q = cleanQuery(req.query.q);
    const suggestions = await suggest({
        Model: VehicleNote,
        q,
        select: "name make model submodel year accessories",
        caps: { make: 2, model: 2, submodel: 2, year: 2, accessory: 3 },
        candidates: (v) => [
            { text: v.name, kind: "vehicle" },
            { text: v.make, kind: "make" },
            { text: v.model, kind: "model" },
            { text: v.submodel, kind: "submodel" },
            { text: v.year, kind: "year" },
            ...(v.accessories || []).map((a) => ({ text: a, kind: "accessory" })),
        ],
        // HIDDEN: customer-name suggestions (customer search is switched off).
        // extra: canViewCustomers(req) ? () => customerSuggestions(q) : undefined,
    });
    res.set("Cache-Control", "private, max-age=30");
    res.json({ suggestions });
}));

// One-time ticket for the live-update WebSocket (/ws). The browser can't send
// an Authorization header on a WebSocket, so it trades its normal login for a
// random 30-second ticket here and puts that in the ws:// URL instead.
vehicleNoteRouter.post("/ws-ticket", async (req, res) => {
    try {
        if (!isRedisReady()) return res.status(503).json({ message: "Live updates are unavailable right now." });
        res.set("Cache-Control", "no-store");
        res.json({ ticket: await issueWsTicket(req.user) });
    } catch (err) {
        logToFile(`[VehicleNotes] ws-ticket failed: ${err.message}`);
        res.status(503).json({ message: "Live updates are unavailable right now." });
    }
});

// "Where is my save?" — the page's safety net when a WebSocket message is missed
// (tab asleep, reconnecting…). Same words as the WebSocket events:
// queued | processing | done | failed. Only the person who started it (or an admin).
vehicleNoteRouter.get("/save-status/:jobId", async (req, res) => {
    try {
        const status = await getVehicleNoteSaveStatus(String(req.params.jobId).slice(0, 100), req.user);
        res.set("Cache-Control", "no-store");
        if (!status) return res.status(404).json({ message: "Save not found." });
        res.json(status);
    } catch (err) {
        // Redis hiccup: tell the page to keep waiting, not that the save failed.
        logToFile(`[VehicleNotes] save-status failed: ${err.message}`);
        res.status(503).json({ message: "Status temporarily unavailable." });
    }
});

// Single vehicle — backs the read-only detail page (/vehicle-notes/:id).
// Internal staff notes and the creator's name are staff/admin only; anyone
// else gets them stripped here (the client hides them for the same roles).
vehicleNoteRouter.get("/:id", async (req, res, next) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(404).json({ message: "Vehicle not found." });
        }
        const vehicle = await VehicleNote.findById(req.params.id)
            .populate("createdBy", "name")
            .populate("customer", "fullName email phone")
            .lean();
        if (!vehicle) return res.status(404).json({ message: "Vehicle not found." });
        vehicle.isFavorite = Boolean(await VehicleFavorite.exists({ user: req.user._id, vehicle: vehicle._id }));

        const canSeeInternal = req.user.role === "staff" || req.user.role === "admin";
        if (!canSeeInternal) {
            vehicle.staffNotes = [];
            delete vehicle.createdBy;
            delete vehicle.customer;
        }
        res.json({ vehicle });
    } catch (err) { next(err); }
});

// Reads the optional `customer` field of a create/update body.
//   undefined        -> { skip: true }   field not sent, leave as is
//   "" / null        -> { clear: true }  detach the customer
//   a customer id    -> { id }           attach that customer (must exist)
// Only staff and admin may touch it at all.
async function resolveCustomerField(req, customer) {
    if (customer === undefined) return { skip: true };
    if (!canViewCustomers(req)) {
        // A non-staff save that carries an empty customer field isn't trying
        // to change anything — only an actual assignment is refused.
        if (customer === null || customer === "") return { skip: true };
        return { error: { status: 403, message: "Only staff and admin can assign a customer." } };
    }
    if (customer === null || customer === "") return { clear: true };
    if (typeof customer !== "string" || !mongoose.isValidObjectId(customer)) {
        return { error: { status: 400, message: "Invalid customer." } };
    }
    const exists = await Customer.exists({ _id: customer });
    if (!exists) return { error: { status: 400, message: "That customer no longer exists." } };
    return { id: customer };
}

// --- Saving a vehicle (create / edit) ---------------------------------------
// Saving a vehicle with photos is slow (a multi-MB document write), so the
// routes below no longer do it while the browser waits:
//
//   1. validate + authorise (fast)                      -> this request
//   2. put the save on the BullMQ queue (Redis)         -> 202 { jobId } at once
//   3. the worker writes to MongoDB                     -> workers/vehicleNoteWorker.js
//   4. progress is pushed to the browser over WebSocket -> realtime/socketServer.js
//      (the page also polls GET /save-status/:jobId as a safety net)
//
// If Redis is down the save simply happens inline, exactly like before, and the
// response is the saved vehicle (200/201) — so the person is never blocked by
// infrastructure. The client handles both shapes.
async function dispatchVehicleSave(req, res, job) {
    const payload = { ...job, user: pickUser(req.user) };
    try {
        const jobId = await enqueueVehicleNoteSave(payload);
        return res.status(202).json({ queued: true, jobId, vehicleId: job.vehicleId, clientRef: job.clientRef });
    } catch (err) {
        // Not "the save is invalid" — only "the queue isn't reachable".
        logToFile(`[VehicleNotes] queue unavailable (${err.message}) — saving inline`);
    }
    const vehicle = await saveVehicleNote(payload);
    if (canViewCustomers(req)) await vehicle.populate("customer", "fullName email phone");
    else vehicle.customer = undefined;
    return res.status(job.kind === "create" ? 201 : 200).json({ vehicle });
}

vehicleNoteRouter.post("/", requireAuth, requirePermission("vehicle-notes.add"), async (req, res, next) => {
    try {
        const input = pickVehicleInput(req.body);

        // Type is hidden on the form now, so it is no longer required.
        if (!input.name || !input.make || !input.model) {
            return res.status(400).json({ message: "Vehicle name, make and model are required." });
        }
        const inputError = validateVehicleInput(input);
        if (inputError) return res.status(400).json({ message: inputError });

        const customerField = await resolveCustomerField(req, req.body.customer);
        if (customerField.error) return res.status(customerField.error.status).json({ message: customerField.error.message });

        // A fixed _id per clientRef makes this create idempotent (see
        // vehicleIdFromClientRef): a double click or a retried request can't
        // produce two vehicles.
        const clientRef = cleanClientRef(req.body.clientRef);
        const vehicleId = clientRef
            ? vehicleIdFromClientRef(req.user._id, clientRef)
            : String(new mongoose.Types.ObjectId());

        await dispatchVehicleSave(req, res, { kind: "create", vehicleId, input, customerField, clientRef });
    } catch (err) { next(err); }
});

vehicleNoteRouter.put("/:id", requireAuth, requirePermission("vehicle-notes.edit"), async (req, res, next) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id) || !(await VehicleNote.exists({ _id: req.params.id }))) {
            return res.status(404).json({ message: "Vehicle not found." });
        }

        const customerField = await resolveCustomerField(req, req.body.customer);
        if (customerField.error) return res.status(customerField.error.status).json({ message: customerField.error.message });

        const input = pickVehicleInput(req.body);
        const inputError = validateVehicleInput(input);
        if (inputError) return res.status(400).json({ message: inputError });

        await dispatchVehicleSave(req, res, {
            kind: "update",
            vehicleId: String(req.params.id),
            input,
            customerField,
            clientRef: cleanClientRef(req.body.clientRef),
        });
    } catch (err) { next(err); }
});

// --- Favorite on / off (per signed-in user) ---------------------------------
// Anyone who can open Vehicle Notes can favorite a vehicle: it only changes their own
// list order, never the vehicle, so it needs no add / edit permission. Both calls are
// idempotent (marking twice, or un-marking something that isn't marked, is fine), so a
// double click or a retried request can't produce an error or a duplicate.
vehicleNoteRouter.put("/:id/favorite", async (req, res, next) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id) || !(await VehicleNote.exists({ _id: req.params.id }))) {
            return res.status(404).json({ message: "Vehicle not found." });
        }
        const key = { user: req.user._id, vehicle: req.params.id };
        if (!(await VehicleFavorite.exists(key)) && (await VehicleFavorite.countDocuments({ user: req.user._id })) >= FAVORITES_MAX) {
            return res.status(400).json({ message: `You can have at most ${FAVORITES_MAX} favorite vehicles. Remove one first.` });
        }
        await VehicleFavorite.updateOne(key, { $setOnInsert: key }, { upsert: true });
        res.json({ vehicleId: String(req.params.id), isFavorite: true });
    } catch (err) { next(err); }
});

vehicleNoteRouter.delete("/:id/favorite", async (req, res, next) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Vehicle not found." });
        await VehicleFavorite.deleteOne({ user: req.user._id, vehicle: req.params.id });
        res.json({ vehicleId: String(req.params.id), isFavorite: false });
    } catch (err) { next(err); }
});

// --- Internal staff notes & comments ---
// Part of the internal content-management layer for Vehicle Notes: any
// authenticated staff/admin user with vehicle-notes access can leave a
// timestamped, attributed note. Guests can reach this router at all only if
// granted the "vehicle-notes" permission, but as a defense-in-depth measure
// staff notes are additionally blocked for the "guest" role outright.
const requireStaffOrAdmin = (req, res, next) => {
    if (req.user.role === "guest") {
        return res.status(403).json({ message: "Internal staff notes are restricted to staff and admin accounts." });
    }
    next();
};

// Strict role check (not the per-user permissions that requirePermission()
// reads) — for an operation that must always be admin-only no matter what has
// been granted to individual users. Used by the customer edit / delete routes
// below.
const requireAdmin = (req, res, next) => {
    if (req.user.role !== "admin") {
        return res.status(403).json({ message: "This action is restricted to admin accounts." });
    }
    next();
};

// Strictly the "staff" and "admin" roles — unlike requireStaffOrAdmin above,
// which only turns away "guest" and would therefore also let through any
// custom role created in User Management. See tireOptionRouter below.
const requireStaffOrAdminOnly = (req, res, next) => {
    if (req.user.role !== "staff" && req.user.role !== "admin") {
        return res.status(403).json({ message: "This action is restricted to staff and admin accounts." });
    }
    next();
};

vehicleNoteRouter.post("/:id/notes", requireStaffOrAdmin, async (req, res, next) => {
    try {
        const { text } = req.body;
        if (!isString(text) || !text.trim()) return res.status(400).json({ message: "Note text is required." });
        const vehicle = await VehicleNote.findByIdAndUpdate(
            req.params.id,
            {
                $push: {
                    staffNotes: {
                        text: text.trim(),
                        authorName: req.user.name || req.user.email,
                        author: req.user._id,
                        createdAt: new Date(),
                    },
                },
            },
            { new: true }
        );
        if (!vehicle) return res.status(404).json({ message: "Vehicle not found." });
        res.status(201).json({ vehicle });
    } catch (err) { next(err); }
});

vehicleNoteRouter.delete("/:id/notes/:noteId", requireStaffOrAdmin, async (req, res, next) => {
    try {
        const vehicle = await VehicleNote.findByIdAndUpdate(
            req.params.id,
            { $pull: { staffNotes: { _id: req.params.noteId } } },
            { new: true }
        );
        if (!vehicle) return res.status(404).json({ message: "Vehicle not found." });
        res.json({ vehicle });
    } catch (err) { next(err); }
});

// Adding / removing a gallery photo changes the vehicle, so it needs the same
// permission as the Edit button.
vehicleNoteRouter.post("/:id/gallery", requireAuth, requirePermission("vehicle-notes.edit"), async (req, res, next) => {
    try {
        const { image } = req.body;
        if (!image || !isString(image)) return res.status(400).json({ message: "image is required." });
        const vehicle = await VehicleNote.findByIdAndUpdate(
            req.params.id,
            { $push: { gallery: await storeImage(image) } },
            { new: true }
        );
        if (!vehicle) return res.status(404).json({ message: "Vehicle not found." });
        res.json({ vehicle });
    } catch (err) { next(err); }
});

vehicleNoteRouter.delete("/:id/gallery", requireAuth, requirePermission("vehicle-notes.edit"), async (req, res, next) => {
    try {
        const { image } = req.body;
        // String only: an object here ({"$ne": null}) would pull EVERY photo.
        if (!image || !isString(image)) return res.status(400).json({ message: "image is required." });
        const vehicle = await VehicleNote.findByIdAndUpdate(
            req.params.id,
            { $pull: { gallery: image } },
            { new: true }
        );
        if (!vehicle) return res.status(404).json({ message: "Vehicle not found." });
        // The photo is gone from this vehicle; remove its file too unless another vehicle still uses it.
        await deleteUnreferencedImages([image]);
        res.json({ vehicle });
    } catch (err) { next(err); }
});

vehicleNoteRouter.delete("/:id", requireAuth, requirePermission("vehicle-notes.delete"), async (req, res, next) => {
    try {
        const vehicle = await VehicleNote.findByIdAndDelete(req.params.id);
        if (!vehicle) return res.status(404).json({ message: "Vehicle not found." });
        // Nobody can favorite a vehicle that no longer exists: drop everyone's marks on it.
        await VehicleFavorite.deleteMany({ vehicle: vehicle._id });
        // Delete the vehicle's photo files too (image, before, after, gallery). A file that
        // another vehicle still references is kept; this never throws (a leftover file is harmless).
        await deleteUnreferencedImages([...collectImagePaths(vehicle)]);
        res.json({ success: true });
    } catch (err) { next(err); }
});

// --- Customer Routes ---
// Customers that a vehicle note can be attached to (see models/Customer.js).
// Everything here is personal data, so the whole router is limited to the
// staff and admin roles (strict role check, not per-user permissions — same
// reasoning as requireStaffOrAdminOnly above):
//   - list / add: staff and admin
//   - edit / delete: admin only
// Email and phone are unique; a clash is reported per field.
const customerRouter = express.Router();
// Staff/admin role AND access to at least one page that works with customers
// (Vehicle Notes, Tire Size Comparison, Tire Size Option): a staff account with no
// page grants must not be able to read the customer list.
customerRouter.use(
    requireAuth,
    requireStaffOrAdminOnly,
    // requireAnyPermission("vehicle-notes", "tire-comparison", "tire-options") // hidden: Tire Size Option is switched off
    requireAnyPermission("vehicle-notes", "tire-comparison")
);

// Which unique field (if any) already belongs to a *different* customer.
async function findCustomerConflict({ email, phone }, excludeId) {
    const or = [];
    if (email) or.push({ email });
    if (phone) or.push({ phone });
    if (or.length === 0) return null;
    const filter = { $or: or };
    if (excludeId) filter._id = { $ne: excludeId };
    const hit = await Customer.findOne(filter).select("email phone").lean();
    if (!hit) return null;
    if (email && hit.email === email) return "A customer with this email already exists.";
    return "A customer with this phone number already exists.";
}

// A unique-index violation that slipped past findCustomerConflict (two
// requests racing) — turn it into the same per-field message.
function duplicateKeyMessage(err) {
    if (err?.code !== 11000) return null;
    const field = Object.keys(err.keyPattern || err.keyValue || {})[0];
    if (field === "email") return "A customer with this email already exists.";
    if (field === "phone") return "A customer with this phone number already exists.";
    return "A customer with these details already exists.";
}

customerRouter.get("/", async (req, res, next) => {
    try {
        const customers = await Customer.find()
            .select("fullName email phone")
            .collation({ locale: "en", strength: 2 })
            .sort({ fullName: 1 })
            .lean();
        res.json({ customers });
    } catch (err) { next(err); }
});

customerRouter.post("/", async (req, res, next) => {
    try {
        const parsed = parseCustomerInput(req.body);
        if (parsed.error) return res.status(400).json({ message: parsed.error });

        const conflict = await findCustomerConflict(parsed.value);
        if (conflict) return res.status(409).json({ message: conflict });

        const customer = await Customer.create({ ...parsed.value, createdBy: req.user._id });
        res.status(201).json({
            customer: { _id: customer._id, fullName: customer.fullName, email: customer.email, phone: customer.phone },
        });
    } catch (err) {
        const dup = duplicateKeyMessage(err);
        if (dup) return res.status(409).json({ message: dup });
        next(err);
    }
});

customerRouter.put("/:id", requireAdmin, async (req, res, next) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(404).json({ message: "Customer not found." });
        }
        // Full replace of the three editable fields — the form always sends all three.
        const parsed = parseCustomerInput(req.body);
        if (parsed.error) return res.status(400).json({ message: parsed.error });

        const conflict = await findCustomerConflict(parsed.value, req.params.id);
        if (conflict) return res.status(409).json({ message: conflict });

        const customer = await Customer.findByIdAndUpdate(
            req.params.id,
            { $set: parsed.value },
            { new: true, runValidators: true }
        ).select("fullName email phone").lean();
        if (!customer) return res.status(404).json({ message: "Customer not found." });
        res.json({ customer });
    } catch (err) {
        const dup = duplicateKeyMessage(err);
        if (dup) return res.status(409).json({ message: dup });
        next(err);
    }
});

// Deleting a customer detaches them from any vehicle notes and saved tire
// comparisons that pointed at them (the vehicles themselves are kept) so nothing
// is left referencing a customer that no longer exists.
// (Tire Size Option presets are no longer touched here — that feature is switched off.)
customerRouter.delete("/:id", requireAdmin, async (req, res, next) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(404).json({ message: "Customer not found." });
        }
        const customer = await Customer.findByIdAndDelete(req.params.id);
        if (!customer) return res.status(404).json({ message: "Customer not found." });
        const detached = await VehicleNote.updateMany({ customer: customer._id }, { $unset: { customer: 1 } });
        // Saved tire comparisons can point at a customer too — detach those as well.
        const detachedComparisons = await SavedComparison.updateMany({ customer: customer._id }, { $unset: { customer: 1 } });
        // Hidden: Tire Size Option presets are switched off, so customers are no longer detached from them.
        // // Tire Size Option presets can point at a customer too — detach those as well.
        // const detachedPresets = await TireOption.updateMany({ customer: customer._id }, { $unset: { customer: 1 } });
        res.json({
            success: true,
            detachedVehicles: detached.modifiedCount ?? 0,
            detachedComparisons: detachedComparisons.modifiedCount ?? 0,
            // detachedPresets: detachedPresets.modifiedCount ?? 0, // hidden: Tire Size Option is switched off
        });
    } catch (err) { next(err); }
});

// --- Saved Comparison Routes ---
// Backs the "Save comparison" popup on the Tire Size Comparison page. Stored in
// its own collection (models/SavedComparison.js), separate from Vehicle Notes.
// The vehicle details use the same Make / Model / Type / Year lists and the
// same Customer documents as Vehicle Notes, and are validated the same way:
// vehicle name, make, model and type are required; the customer is optional
// and, like on Vehicle Notes, only staff and admin may attach one.
const savedComparisonRouter = express.Router();
savedComparisonRouter.use(requireAuth);

// One side of the comparison: width / aspect / rim must all be positive numbers.
function parseComparisonTire(tire) {
    if (!tire || typeof tire !== "object") return null;
    const out = { width: Number(tire.width), aspect: Number(tire.aspect), rim: Number(tire.rim) };
    return Object.values(out).every((n) => Number.isFinite(n) && n > 0) ? out : null;
}

// Lists every saved comparison (newest first) for the "Saved comparisons"
// table at the bottom of the Tire Size Comparison page. Anyone who can open
// that page may read it; saving still needs "tire-comparison.save" (below).
// The photo gallery is left out — base64 images would make the list huge and
// the table doesn't show them. As on Vehicle Notes, the customer (name, email,
// phone) is personal data and is only sent to staff and admin.
savedComparisonRouter.get("/", requirePermission("tire-comparison"), async (req, res, next) => {
    try {
        let query = SavedComparison.find().select("-gallery").sort({ createdAt: -1 });
        query = canViewCustomers(req)
            ? query.populate("customer", "fullName email phone")
            : query.select("-customer");
        const comparisons = await query;
        res.json({ comparisons });
    } catch (err) { next(err); }
});

// Paginated + searchable version of the list above (cursor based — see
// utils/pagination.js); this is what the Saved comparisons table uses.
// GET /saved-comparisons/page?q=&make=&model=&type=&customer=&yearFrom=&yearTo=&limit=10&cursor=...
savedComparisonRouter.get("/page", requirePermission("tire-comparison"), pageRoute(async (req, res) => {
    const q = cleanQuery(req.query.q);
    const { params, filters } = vehicleListFilters(req.query, req);
    const exact = parseExact(req.query.exact);
    const customerIds = await matchingCustomerIds(req, q, exact);
    const staff = canViewCustomers(req);
    const result = await keysetPage({
        Model: SavedComparison,
        scope: "saved-comparisons",
        userId: req.user._id,
        q,
        exact,
        params,
        filters,
        searchAlso: customerIds.length ? [{ customer: { $in: customerIds } }] : [],
        limit: parseLimit(req.query.limit),
        cursor: typeof req.query.cursor === "string" ? req.query.cursor : undefined,
        select: staff ? "-gallery" : "-gallery -customer",
        populate: staff ? [["customer", "fullName email phone"]] : [],
        withTotal: true,
    });
    res.json(result);
}));

// Type-ahead for the search box: GET /saved-comparisons/suggest?q=hil
savedComparisonRouter.get("/suggest", requirePermission("tire-comparison"), pageRoute(async (req, res) => {
    const q = cleanQuery(req.query.q);
    const suggestions = await suggest({
        Model: SavedComparison,
        q,
        select: "name make model year comparison.tireA comparison.tireB",
        caps: { make: 2, model: 2, year: 2, size: 2, customer: 3 },
        candidates: (c) => {
            const size = (t) => (t?.width ? { text: `${t.width}/${t.aspect} R${t.rim}`, kind: "size" } : null);
            return [
                { text: c.name, kind: "vehicle" },
                { text: c.make, kind: "make" },
                { text: c.model, kind: "model" },
                { text: c.year, kind: "year" },
                size(c.comparison?.tireA),
                size(c.comparison?.tireB),
            ];
        },
        extra: canViewCustomers(req) ? () => customerSuggestions(q) : undefined,
    });
    res.set("Cache-Control", "private, max-age=30");
    res.json({ suggestions });
}));

// Values for the filter dropdowns (the table is paged, so they can no longer be
// read off the rows): Make always, Model once a Make is picked, Type once a
// Make + Model are picked, and the years on file. Each is an index-only
// `distinct` (DISTINCT_SCAN over the compound indexes), so it stays cheap; the
// client also caches the result.
// GET /saved-comparisons/facets?make=&model=
savedComparisonRouter.get("/facets", requirePermission("tire-comparison"), pageRoute(async (req, res) => {
    const make = cleanString(req.query.make);
    const model = make ? cleanString(req.query.model) : "";
    const [makes, models, types, years] = await Promise.all([
        SavedComparison.distinct("make"),
        make ? SavedComparison.distinct("model", { make }) : [],
        make && model ? SavedComparison.distinct("type", { make, model }) : [],
        SavedComparison.distinct("year"),
    ]);
    const text = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true });
    res.set("Cache-Control", "private, max-age=30");
    res.json({
        makes: makes.filter(Boolean).sort(text),
        models: models.filter(Boolean).sort(text),
        types: types.filter(Boolean).sort(text),
        years: years.filter(isValidModelYear).map(Number).sort((a, b) => a - b),
    });
}));

savedComparisonRouter.post("/", requirePermission("tire-comparison.save"), async (req, res, next) => {
    try {
        const { name, make, model, type, year, engine, tyre, gallery, customer, tireA, tireB, diffPct } = req.body;

        if (!name || !make || !model || !type) {
            return res.status(400).json({ message: "Vehicle name, make, model and type are required." });
        }
        const yearMessage = modelYearProblem(year);
        if (yearMessage) return res.status(400).json({ message: yearMessage });
        const a = parseComparisonTire(tireA);
        const b = parseComparisonTire(tireB);
        if (!a || !b) {
            return res.status(400).json({ message: "Both tires need a valid width, aspect and rim." });
        }

        const customerField = await resolveCustomerField(req, customer);
        if (customerField.error) return res.status(customerField.error.status).json({ message: customerField.error.message });

        // normalizeSpec is the Vehicle Notes helper: tolerant of a blank engine
        // or partly-filled tyre numbers.
        const spec = normalizeSpec({ engine, tyre });
        const diff = Number(diffPct);

        const saved = await SavedComparison.create({
            name,
            make,
            model,
            type,
            year,
            engine: spec?.engine ?? "",
            tyre: spec?.tyre,
            gallery: Array.isArray(gallery) ? gallery.filter((g) => typeof g === "string") : [],
            ...(customerField.id && { customer: customerField.id }),
            comparison: {
                tireA: a,
                tireB: b,
                diffPct: Number.isFinite(diff) ? diff : undefined,
                summary: `${a.width}/${a.aspect}R${a.rim} vs ${b.width}/${b.aspect}R${b.rim}`,
            },
            createdBy: req.user._id,
        });
        if (canViewCustomers(req)) await saved.populate("customer", "fullName email phone");
        else saved.customer = undefined;
        res.status(201).json({ comparison: saved });
    } catch (err) { next(err); }
});

// --- Vehicle Lookup Routes (predefined Make/Model/Type dropdown data) ---
// Backs the cascading Make -> Model -> Type dropdowns on the Vehicle Notes
// "Add / Edit vehicle" form, and the Make dropdown on the Tire Size Option
// preset popup. Read access matches vehicle-notes. Downloading and uploading
// the whole table are separate per-user permissions
// (vehicle-notes.database.download / .upload) — an upload wipes and
// re-populates the reference table for every user, so grant it sparingly.
//
// Writing to the reference lists (adding and deleting Makes, Models, Types
// and Years) is limited to the staff and admin roles — requireStaffOrAdminOnly
// rather than per-user permissions, so the shared lists can only ever be
// edited by staff and admin accounts. The UI gates the same way:
// see `isStaffOrAdmin` in pages/vehiclenotes.jsx and `canManagePresets` in
// pages/tiresizeoption.jsx.
const vehicleLookupRouter = express.Router();

const VEHICLE_LOOKUP_CACHE_TTL_SECONDS = Number(process.env.VEHICLE_LOOKUP_CACHE_TTL_SECONDS) || 3600;

// The Make list is read by two pages — Vehicle Notes and Tire Size Option —
// so it's readable with access to either one. Registered ahead of the
// router-level vehicle-notes guard below so a role that has Tire Size Option
// but not Vehicle Notes can still fill in the preset form's Make dropdown.
// Merges the Make/Model/Type table with makes that were added on their own
// (see models/VehicleLookupMake.js).
// hidden: Tire Size Option is switched off, so it no longer unlocks the Make list:
// vehicleLookupRouter.get("/makes", requireAuth, requireAnyPermission("vehicle-notes", "tire-options", "tire-comparison.save"), async (req, res, next) => {
vehicleLookupRouter.get("/makes", requireAuth, requireAnyPermission("vehicle-notes", "tire-comparison.save"), async (req, res, next) => {
    try {
        const makes = await cached("vehicle-lookup:makes", VEHICLE_LOOKUP_CACHE_TTL_SECONDS, async () => {
            const [fromLookup, standalone] = await Promise.all([
                VehicleLookup.distinct("make"),
                VehicleLookupMake.distinct("make"),
            ]);
            return Array.from(new Set([...fromLookup, ...standalone])).filter(Boolean).sort();
        });
        res.json({ makes });
    } catch (err) { next(err); }
});

// The Save comparison popup on the Tire Size Comparison page uses the same
// Make / Model / Type / Year dropdowns, so those four read-only lists are also
// readable with "tire-comparison.save". Everything else on this router
// (quick-add, delete) still needs Vehicle Notes access.
//
// The one exception is the database download / upload (GET /export, POST
// /import): those buttons now live on Reporting & Data Export, so they are
// guarded only by their own element permissions further down
// (vehicle-notes.database.download / .upload, which sit under "reports") and
// skip this Vehicle Notes page guard. Any other path or method — including a
// slightly different spelling of these two — still goes through it.
const lookupReadGuard = requireAnyPermission("vehicle-notes", "tire-comparison.save");
const lookupFullGuard = requirePermission("vehicle-notes");
const isDatabaseTransfer = (req) =>
    (req.method === "GET" && req.path === "/export") || (req.method === "POST" && req.path === "/import");
vehicleLookupRouter.use(requireAuth, (req, res, next) => {
    if (isDatabaseTransfer(req)) return next();
    const isListRead = req.method === "GET" && ["/models", "/types", "/years", "/options"].includes(req.path);
    return (isListRead ? lookupReadGuard : lookupFullGuard)(req, res, next);
});

vehicleLookupRouter.get("/models", async (req, res, next) => {
    try {
        const { make } = req.query;
        if (!make) return res.status(400).json({ message: "make is required." });
        const models = await cached(`vehicle-lookup:models:${make}`, VEHICLE_LOOKUP_CACHE_TTL_SECONDS, () =>
            VehicleLookup.distinct("model", { make }).then((m) => m.filter(Boolean).sort())
        );
        res.json({ models });
    } catch (err) { next(err); }
});

vehicleLookupRouter.get("/types", async (req, res, next) => {
    try {
        const { make, model } = req.query;
        const query = {};
        if (make) query.make = make;
        if (model) query.model = model;
        const cacheKey = `vehicle-lookup:types:${make || ""}:${model || ""}`;
        const types = await cached(cacheKey, VEHICLE_LOOKUP_CACHE_TTL_SECONDS, () =>
            VehicleLookup.distinct("type", query).then((t) => t.filter(Boolean).sort())
        );
        res.json({ types });
    } catch (err) { next(err); }
});

// Independent of make/model/type — see models/VehicleLookupYear.js for why.
// Sorted numerically where possible (plain 4-digit years) and falls back to
// alphabetical for anything else (e.g. a free-text "2015-2020" range value).
vehicleLookupRouter.get("/years", async (req, res, next) => {
    try {
        const years = await cached("vehicle-lookup:years", VEHICLE_LOOKUP_CACHE_TTL_SECONDS, () =>
            VehicleLookupYear.distinct("year").then((y) =>
                y.filter(isValidModelYear).sort((a, b) => {
                    const na = Number(a), nb = Number(b);
                    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
                    return String(a).localeCompare(String(b));
                })
            )
        );
        res.json({ years });
    } catch (err) { next(err); }
});

// Submodel / Tire size / Wheel offset / Accessory dropdown lists (see models/VehicleLookupOption.js).
// GET /vehicle-lookup/options?kind=submodel|tire-size|wheel-offset|accessory -> { options: [...] }
// Readable by the same roles as the Year list above.
vehicleLookupRouter.get("/options", async (req, res, next) => {
    try {
        const kind = typeof req.query.kind === "string" ? req.query.kind : "";
        if (!isLookupOptionKind(kind)) return res.status(400).json({ message: "Unknown list." });
        const options = await cached(`vehicle-lookup:options:${kind}`, VEHICLE_LOOKUP_CACHE_TTL_SECONDS, () =>
            listVehicleLookupOptions(kind)
        );
        res.json({ options });
    } catch (err) { next(err); }
});

vehicleLookupRouter.get("/export", requirePermission("vehicle-notes.database.download"), async (req, res, next) => {
    try {
        const rows = await VehicleLookup.find().sort({ make: 1, model: 1 }).lean();
        const buffer = buildVehicleLookupWorkbook(rows);
        res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        res.setHeader("Content-Disposition", `attachment; filename="vehicle-notes-database-${Date.now()}.xlsx"`);
        res.send(buffer);
    } catch (err) { next(err); }
});

vehicleLookupRouter.post("/import", requirePermission("vehicle-notes.database.upload"), async (req, res, next) => {
    try {
        const { fileBase64 } = req.body;
        if (!fileBase64 || typeof fileBase64 !== "string") {
            return res.status(400).json({ message: "fileBase64 (the .xlsx file, base64-encoded) is required." });
        }
        const buffer = Buffer.from(fileBase64, "base64");
        const result = await importVehicleLookupWorkbook(buffer);
        res.json(result);
    } catch (err) { next(err); }
});

// Adds one Make/Model/Type combo to the predefined list — this is what lets
// someone filling out the Vehicle Notes form type a brand new value instead
// of picking from the dropdown, and have it become a real dropdown option
// from then on. Staff and admin only, so the shared lists can't be grown by
// anyone else. Upserts, so submitting an existing combo again is a harmless
// no-op.
vehicleLookupRouter.post("/quick-add", requireStaffOrAdminOnly, async (req, res, next) => {
    try {
        const { make, model, type } = req.body;
        if (!make || !model || !type) {
            return res.status(400).json({ message: "make, model and type are all required." });
        }
        await quickAddVehicleLookup({ make: String(make).trim(), model: String(model).trim(), type: String(type).trim() });
        res.json({ ok: true });
    } catch (err) { next(err); }
});

// Same idea, for the independent Year dropdown — and gated the same way, so
// Year is no longer the one list any authenticated user could grow.
vehicleLookupRouter.post("/quick-add-year", requireStaffOrAdminOnly, async (req, res, next) => {
    try {
        const { year } = req.body;
        if (!year) return res.status(400).json({ message: "year is required." });
        const yearMessage = modelYearProblem(year);
        if (yearMessage) return res.status(400).json({ message: yearMessage });
        await quickAddVehicleLookupYear(String(year).trim());
        res.json({ ok: true });
    } catch (err) { next(err); }
});

// Same idea for the Submodel / Tire size / Wheel offset lists — staff and admin
// only, like Make / Model / Type / Year. The value is normalised and validated per
// list (a tire size must be width / aspect / rim, an offset a whole number of mm).
vehicleLookupRouter.post("/quick-add-option", requireStaffOrAdminOnly, async (req, res, next) => {
    try {
        const kind = typeof req.body?.kind === "string" ? req.body.kind : "";
        if (!isLookupOptionKind(kind)) return res.status(400).json({ message: "Unknown list." });
        const value = normalizeLookupOptionValue(kind, req.body?.value);
        if (!value) return res.status(400).json({ message: "That value isn't valid for this list." });
        // For accessories the stored value can differ in case from what was typed
        // ("bull bar" -> the existing "Bull Bar"): hand the stored one back.
        const stored = await quickAddVehicleLookupOption(kind, value);
        res.json({ ok: true, value: stored || value });
    } catch (err) { next(err); }
});

// Adds a Make on its own — the Tire Size Option preset popup only has a Make
// to pick (no Model/Type), so this is how "+ Add new preset name…" there
// becomes a real dropdown option. That popup is a staff-and-admin tool (the
// preset itself is created under requireStaffOrAdminOnly), so this matches.
// Upserts.
vehicleLookupRouter.post("/make", requireStaffOrAdminOnly, async (req, res, next) => {
    try {
        const make = typeof req.body?.make === "string" ? req.body.make.trim() : "";
        if (!make) return res.status(400).json({ message: "make is required." });
        await addVehicleLookupMake(make);
        res.json({ ok: true });
    } catch (err) { next(err); }
});

// Delete a Make / Model / Type / Year from the dropdown data — staff and
// admin. Values come from the query string and are only accepted as plain
// strings: these go straight into a deleteMany() filter, so an object like
// ?make[$ne]=x must never reach it. Already-saved Vehicle Notes and tire
// presets keep the make/model/type/year text they were saved with.
const queryString = (value) => (typeof value === "string" ? value.trim() : "");

// Removes the Make and everything under it (its Models and Types). This is
// also what "delete a preset name" on the Tire Size Option popup calls — the
// preset name dropdown is this same shared Make list.
vehicleLookupRouter.delete("/make", requireStaffOrAdminOnly, async (req, res, next) => {
    try {
        const make = queryString(req.query.make);
        if (!make) return res.status(400).json({ message: "make is required." });
        const removed = await deleteVehicleLookupMake(make);
        if (!removed) return res.status(404).json({ message: "Make not found." });
        res.json({ ok: true, removed });
    } catch (err) { next(err); }
});

// Removes one Model (and its Types) from under a Make; the Make stays.
vehicleLookupRouter.delete("/model", requireStaffOrAdminOnly, async (req, res, next) => {
    try {
        const make = queryString(req.query.make);
        const model = queryString(req.query.model);
        if (!make || !model) return res.status(400).json({ message: "make and model are required." });
        const removed = await deleteVehicleLookupModel(make, model);
        if (!removed) return res.status(404).json({ message: "Model not found." });
        res.json({ ok: true, removed });
    } catch (err) { next(err); }
});

// Removes one Type from a Make + Model; the Make stays.
vehicleLookupRouter.delete("/type", requireStaffOrAdminOnly, async (req, res, next) => {
    try {
        const make = queryString(req.query.make);
        const model = queryString(req.query.model);
        const type = queryString(req.query.type);
        if (!make || !model || !type) return res.status(400).json({ message: "make, model and type are required." });
        const removed = await deleteVehicleLookupType(make, model, type);
        if (!removed) return res.status(404).json({ message: "Type not found." });
        res.json({ ok: true, removed });
    } catch (err) { next(err); }
});

// Removes one Year from the independent Year list. Nothing cascades — a Year
// has no Models or Types under it (see models/VehicleLookupYear.js).
vehicleLookupRouter.delete("/year", requireStaffOrAdminOnly, async (req, res, next) => {
    try {
        const year = queryString(req.query.year);
        if (!year) return res.status(400).json({ message: "year is required." });
        const removed = await deleteVehicleLookupYear(year);
        if (!removed) return res.status(404).json({ message: "Year not found." });
        res.json({ ok: true, removed });
    } catch (err) { next(err); }
});

// Removes one value from the Submodel / Tire size / Wheel offset lists. Nothing
// cascades, and vehicle notes already saved keep the value they were saved with.
vehicleLookupRouter.delete("/option", requireStaffOrAdminOnly, async (req, res, next) => {
    try {
        const kind = queryString(req.query.kind);
        if (!isLookupOptionKind(kind)) return res.status(400).json({ message: "Unknown list." });
        const value = queryString(req.query.value);
        if (!value) return res.status(400).json({ message: "value is required." });
        const removed = await deleteVehicleLookupOption(kind, value);
        if (!removed) return res.status(404).json({ message: "Value not found." });
        res.json({ ok: true, removed });
    } catch (err) { next(err); }
});

// One-off catch-up: adds every Submodel / Tire size / Wheel offset value that is
// already saved on a vehicle note to the dropdown lists (it only ever ADDS). Saving
// a vehicle now does this by itself; this is for values saved before that, which
// otherwise show in the edit form as a lone row that isn't really in the list.
// Don't call it routinely — values someone deleted from a list would come back.
vehicleLookupRouter.post("/sync-options", requireStaffOrAdminOnly, async (req, res, next) => {
    try {
        const added = await seedVehicleLookupOptionsFromNotes();
        res.json({ ok: true, added });
    } catch (err) { next(err); }
});

// --- Tire Options Routes ---
// HIDDEN: the Tire Size Option feature is switched off. This router is kept
// intact but is NOT mounted (see `app.use("/tire-options", ...)` near the bottom),
// so none of these endpoints respond. To bring the feature back, uncomment that
// line, move "tire-options" from HIDDEN_PAGE_KEYS back to NAV_PAGES in
// config/permissionCatalog.js, and undo the matching "hidden:" comments on the client.
// Create/update/delete are limited to the staff and admin roles (see
// requireStaffOrAdminOnly above) — everyone with tire-options page access
// can still browse the library (used by the Calculator/Comparison/Plus Size
// pages), but only staff and admin can add to, edit, or remove from the
// shared preset list itself.
//
// A preset has no free-text name: it's named after the Make picked from the
// dropdown, so `label` always mirrors `make` (label stays on the document
// because the Calculator, Comparison, Tech Data and suggestion chips all
// read it).
const tireOptionRouter = express.Router();

// The preset's optional customer is one of the shared customers (the same
// /customers list Vehicle Notes uses); only the link is stored on the preset.
// Customer name / email / phone are personal data: only staff and admin get the
// populated customer. Everyone else (the Calculator, Comparison and Plus Size
// pages read this list too) gets the preset without it.
// The preset list feeds the Calculator, Comparison, Plus Size, Tech Data and Tire
// Size Option pages, so any of those five unlocks it (it used to need only a
// login). The customer on a preset is only sent to staff/admin who also hold
// Tire Size Option.
const TIRE_OPTION_READ_PAGES = ["tire-options", "tire-calculator", "tire-comparison", "plus-size", "tech-data"];
tireOptionRouter.get("/", requireAuth, requireAnyPermission(...TIRE_OPTION_READ_PAGES), async (req, res, next) => {
    try {
        let query = TireOption.find().sort({ createdAt: -1 });
        query = canViewCustomers(req) && hasPermission(req.access, "tire-options")
            ? query.populate("customer", "fullName email phone")
            : query.select("-customer");
        const options = await query;
        res.json({ options });
    } catch (err) { next(err); }
});

// Paginated + searchable version of the list above (cursor based — see
// utils/pagination.js); this is what the Tire Size Option page uses. The full
// list above stays for the Calculator / Comparison / Plus Size pickers.
// GET /tire-options/page?q=&customer=&limit=10&cursor=...
tireOptionRouter.get("/page", requireAuth, requirePermission("tire-options"), pageRoute(async (req, res) => {
    const q = cleanQuery(req.query.q);
    const staff = canViewCustomers(req);
    const params = {};
    const filters = {};
    const customer = cleanString(req.query.customer);
    if (customer && staff && mongoose.isValidObjectId(customer)) {
        params.customer = customer;
        filters.customer = customer;
    }
    const exact = parseExact(req.query.exact);
    const customerIds = await matchingCustomerIds(req, q, exact);
    const result = await keysetPage({
        Model: TireOption,
        scope: "tire-options",
        userId: req.user._id,
        q,
        exact,
        params,
        filters,
        searchAlso: customerIds.length ? [{ customer: { $in: customerIds } }] : [],
        limit: parseLimit(req.query.limit),
        cursor: typeof req.query.cursor === "string" ? req.query.cursor : undefined,
        select: staff ? undefined : "-customer",
        populate: staff ? [["customer", "fullName email phone"]] : [],
        withTotal: true,
    });
    res.json(result);
}));

// Type-ahead for the search box: GET /tire-options/suggest?q=toy
tireOptionRouter.get("/suggest", requireAuth, requirePermission("tire-options"), pageRoute(async (req, res) => {
    const q = cleanQuery(req.query.q);
    const suggestions = await suggest({
        Model: TireOption,
        q,
        select: "label width aspect rim",
        candidates: (t) => [
            { text: t.label, kind: "preset" },
            { text: `${t.width}/${t.aspect} R${t.rim}`, kind: "size" },
        ],
        extra: canViewCustomers(req) ? () => customerSuggestions(q) : undefined,
    });
    res.set("Cache-Control", "private, max-age=30");
    res.json({ suggestions });
}));

tireOptionRouter.post("/", requireAuth, requirePermission("tire-options"), requireStaffOrAdminOnly, async (req, res, next) => {
    try {
        const { label, make, width, aspect, rim, customer } = req.body;
        const cleanMake = typeof make === "string" ? make.trim() : "";
        // The Make is the preset's name; `label` is only honored as a
        // fallback for a caller that doesn't send a make.
        const cleanLabel = cleanMake || (typeof label === "string" ? label.trim() : "");
        if (!cleanLabel || !width || !aspect || !rim) {
            return res.status(400).json({ message: "All fields are required." });
        }
        const customerField = await resolveCustomerField(req, customer);
        if (customerField.error) return res.status(customerField.error.status).json({ message: customerField.error.message });

        const option = await TireOption.create({
            label: cleanLabel,
            make: cleanMake,
            width,
            aspect,
            rim,
            ...(customerField.id && { customer: customerField.id }),
            createdBy: req.user._id,
        });

        // Keep oe_tiresize in sync with the Tire Size Option library — insert
        // only (see upsertOeTireSize), so a size that's already on file from
        // another source is left untouched.
        upsertOeTireSize(
            { width: option.width, aspect: option.aspect, rim: option.rim },
            "tire-options",
            { sourceRef: option._id, label: option.label }
        ).catch((err) => logToFile(`[OeTireSize] sync from TireOption create failed: ${err.message}`));

        await option.populate("customer", "fullName email phone");
        res.status(201).json({ option });
    } catch (err) { next(err); }
});

tireOptionRouter.put("/:id", requireAuth, requirePermission("tire-options"), requireStaffOrAdminOnly, async (req, res, next) => {
    try {
        const { label, make, width, aspect, rim, customer } = req.body;
        const customerField = await resolveCustomerField(req, customer);
        if (customerField.error) return res.status(customerField.error.status).json({ message: customerField.error.message });

        const update = {};
        if (make !== undefined) update.make = typeof make === "string" ? make.trim() : "";
        // Name follows the Make; `label` on its own only applies when no make is being set.
        if (update.make) update.label = update.make;
        else if (typeof label === "string" && label.trim()) update.label = label.trim();
        if (width) update.width = width;
        if (aspect) update.aspect = aspect;
        if (rim) update.rim = rim;
        if (customerField.id) update.customer = customerField.id;
        if (customerField.clear) update.$unset = { customer: 1 };

        const option = await TireOption.findByIdAndUpdate(req.params.id, update, { new: true });
        if (!option) return res.status(404).json({ message: "Preset not found." });

        // A width/aspect/rim edit can introduce a size oe_tiresize hasn't
        // seen yet — sync it the same way the create route does.
        upsertOeTireSize(
            { width: option.width, aspect: option.aspect, rim: option.rim },
            "tire-options",
            { sourceRef: option._id, label: option.label }
        ).catch((err) => logToFile(`[OeTireSize] sync from TireOption update failed: ${err.message}`));

        await option.populate("customer", "fullName email phone");
        res.json({ option });
    } catch (err) { next(err); }
});

tireOptionRouter.delete("/:id", requireAuth, requirePermission("tire-options"), requireStaffOrAdminOnly, async (req, res, next) => {
    try {
        const option = await TireOption.findByIdAndDelete(req.params.id);
        if (!option) return res.status(404).json({ message: "Preset not found." });
        res.json({ success: true });
    } catch (err) { next(err); }
});

// --- Plus Size Recommendation Routes ---
const plusSizeRouter = express.Router();
// Everything here needs the Plus Size Options page, except the OE library
// download / upload: those buttons now live on Reporting & Data Export, so they
// are guarded only by their own element permissions (plus-size.download /
// plus-size.upload, which sit under "reports"). Anything else — including a
// different spelling of those two paths — still goes through the page guard.
const plusSizePageGuard = requirePermission("plus-size");
const isOeLibraryTransfer = (req) =>
    (req.method === "POST" && req.path === "/oe-tiresize/import") ||
    (req.method === "GET" && req.path === "/oe-tiresize/export");
plusSizeRouter.use(requireAuth, (req, res, next) =>
    isOeLibraryTransfer(req) ? next() : plusSizePageGuard(req, res, next));

const PLUS_SIZE_HEIGHT_TOLERANCE_PCT = Number(process.env.PLUS_SIZE_HEIGHT_TOLERANCE_PCT) || 0.03;
const PLUS_SIZE_TREAD_TOLERANCE_PCT = Number(process.env.PLUS_SIZE_TREAD_TOLERANCE_PCT) || 0.15;

plusSizeRouter.post("/search", async (req, res, next) => {
    try {
        const { width, aspect, rim } = req.body;
        // TEMPORARILY DISABLED — targetRim / heightTolerancePct /
        // treadTolerancePct / sortBy overrides from the request body.
        // Reason: the frontend controls for these (Target rim, Height
        // tolerance, Tread width tolerance, Sort results by on the Plus
        // Size page) have a bug where clearing/leaving the tolerance
        // fields blank sends heightTolerancePct/treadTolerancePct as 0
        // instead of omitting them, since Number("") === 0 in JS — so the
        // search silently ran at a 0% tolerance (effectively "exact float
        // match only") and always came back empty. Disabling the override
        // path here (in step with the matching frontend fields, also
        // commented out in pages/plussizeoptions.jsx) makes every search
        // fall back to the server's own defaults below, every time,
        // matching the spec: OE width/aspect/rim in, its own height AND
        // tread-width ranges computed, then a straight match against
        // oe_tiresize (both ranges must be met) with no manual overrides. Re-enable by uncommenting
        // this destructure and the two blocks below once the frontend
        // fields are fixed to send `undefined` (not `0`/`""`) when empty.
        // const { targetRim, heightTolerancePct, treadTolerancePct, sortBy } = req.body;
        // targetRim ("New rim" on the Plus Size page) is the one override that is
        // live again: it only narrows which rim the matches come from. It is
        // ignored when blank/non-numeric, so it can never reproduce the
        // "0% tolerance" empty-field bug described above.
        const { targetRim } = req.body;
        const oe = { width: Number(width), aspect: Number(aspect), rim: Number(rim) };
        if (!oe.width || !oe.aspect || !oe.rim) {
            return res.status(400).json({ message: "OE width, aspect and rim are required." });
        }

        // Client can narrow/widen the tolerance windows per search; falls back
        // to the server-configured defaults when not supplied.
        // TEMPORARILY DISABLED — see the note above; always use the server
        // defaults for now instead of reading an override from the client.
        // const heightTolPct = Number.isFinite(Number(heightTolerancePct)) && heightTolerancePct !== ""
        //     ? Math.max(0, Number(heightTolerancePct))
        //     : PLUS_SIZE_HEIGHT_TOLERANCE_PCT * 100;
        // const treadTolPct = Number.isFinite(Number(treadTolerancePct)) && treadTolerancePct !== ""
        //     ? Math.max(0, Number(treadTolerancePct))
        //     : PLUS_SIZE_TREAD_TOLERANCE_PCT * 100;
        const heightTolPct = PLUS_SIZE_HEIGHT_TOLERANCE_PCT * 100;
        const treadTolPct = PLUS_SIZE_TREAD_TOLERANCE_PCT * 100;

        // Step 1: run the OE size through the exact same worksheet formulas
        // used to precompute every oe_tiresize row — overall height, tread
        // width, and the upper/lower bound of each at the requested
        // tolerance (e.g. height x 1.03 / x 0.97 for a 3% window).
        const oeLimits = tireToleranceLimits(oe, {
            heightTolerance: heightTolPct / 100,
            treadTolerance: treadTolPct / 100,
        });
        const oeHeight = oeLimits.overallHeightIn;
        const oeTread = oeLimits.treadWidthIn;

        // Step 2: once the OE's own height AND tread-width ranges are known,
        // query oe_tiresize for rows that satisfy BOTH conditions:
        //   1. precomputed overallHeightIn between the height lower/upper limit
        //   2. precomputed treadWidthIn   between the tread  lower/upper limit
        // A size is only suggested when both are met — failing either one
        // drops it. It is still a plain range query against the library (the
        // {rim,overallHeightIn} index narrows first, tread is checked on the
        // survivors) instead of loading every row and computing tire math
        // per-candidate.
        const query = {
            overallHeightIn: { $gte: oeLimits.heightLowerLimitIn, $lte: oeLimits.heightUpperLimitIn },
            treadWidthIn: { $gte: oeLimits.treadLowerLimitIn, $lte: oeLimits.treadUpperLimitIn },
            // Hidden: Tire Size Option is switched off, so OE rows that were synced
            // from its presets (source "tire-options") are never returned — for any
            // user, admin included. Remove this line to show them again.
            source: { $ne: "tire-options" },
        };
        // targetRim narrowing ("New rim") — see the note above.
        const targetRimNum = Number(targetRim);
        if (Number.isFinite(targetRimNum) && targetRimNum > 0) query.rim = targetRimNum;
        // Every row returned here is already inside BOTH the overall-height
        // window and the tread-width window.
        const toleranceMatches = await OeTireSize.find(query).lean();

        // Step 3: diff vs the OE (height and tread) from the precomputed
        // overallHeightIn / treadWidthIn already stored on each candidate (no
        // re-derivation needed) — used for display and the "closest first" ranking.
        const withinTolerance = toleranceMatches
            .map((c) => {
                const heightDiffPct = ((c.overallHeightIn - oeHeight) / oeHeight) * 100;
                const treadDiffPct = ((c.treadWidthIn - oeTread) / oeTread) * 100;
                return {
                    _id: c._id,
                    label: c.label || "",
                    width: c.width,
                    aspect: c.aspect,
                    rim: c.rim,
                    source: c.source,
                    overallHeightIn: Number(c.overallHeightIn.toFixed(3)),
                    treadWidthIn: Number(c.treadWidthIn.toFixed(3)),
                    heightDiffPct: Number(heightDiffPct.toFixed(3)),
                    treadDiffPct: Number(treadDiffPct.toFixed(3)),
                };
            })
            // Tread width is a real filter again: it is applied in the query
            // above (treadWidthIn between the tread lower/upper limit), so a
            // size is only suggested when BOTH its overall height and its tread
            // width are inside the OE's windows. (e.g. 305/35R20 for a 265/55R17
            // OE: height -0.249% is fine, but tread +15.094% is past the 15%
            // limit, so it is no longer suggested.)
            .map((r) => ({
                ...r,
                // Percentage-difference ranking score: combined closeness to OE
                // across both height and tread, smaller is better.
                combinedDiffPct: Number((Math.abs(r.heightDiffPct) + Math.abs(r.treadDiffPct)).toFixed(3)),
            }));

        // "Closest matches (difference closest to zero) displayed first" —
        // sort ascending on |diff|, so the #1 rank is always the nearest
        // match, not just the first survivor of the tolerance filters above.
        // TEMPORARILY DISABLED — sortBy override (see note above); always
        // sort by the combined height+tread closeness for now.
        // const sortKey = { height: "heightDiffPct", tread: "treadDiffPct", combined: "combinedDiffPct" }[sortBy] || "combinedDiffPct";
        const sortKey = "combinedDiffPct";
        withinTolerance.sort((a, b) => Math.abs(a[sortKey]) - Math.abs(b[sortKey]));
        const results = withinTolerance.map((r, i) => ({ ...r, rank: i + 1 }));

        res.json({
            oe: {
                ...oe,
                // 4dp, not 3 — precise enough that formatInches() on the client
                // (which itself always shows 4dp) displays the real computed
                // value instead of a zero-padded 3dp one (28.4760 vs the actual
                // 28.4764). This is the OE's own height/tread, never rounded
                // for the tolerance window below — see tireToleranceLimits().
                overallHeightIn: Number(oeHeight.toFixed(4)),
                treadWidthIn: Number(oeTread.toFixed(4)),
                // The actual window this search queried against — sending it
                // back lets the tolerance cards on the Plus Size page display
                // exactly what was used, instead of re-deriving it client-side
                // from the (rounded) overallHeightIn above, which is what
                // produced the ~0.0001" drift off the worksheet noticed
                // earlier (28.4760-based lower/upper vs the true
                // 28.4764-based ones). buildToleranceWindow() in
                // plussizeoptions.jsx already prefers these fields when present.
                heightLowerLimitIn: Number(oeLimits.heightLowerLimitIn.toFixed(4)),
                heightUpperLimitIn: Number(oeLimits.heightUpperLimitIn.toFixed(4)),
                treadLowerLimitIn: Number(oeLimits.treadLowerLimitIn.toFixed(4)),
                treadUpperLimitIn: Number(oeLimits.treadUpperLimitIn.toFixed(4)),
            },
            tolerances: { heightPct: heightTolPct, treadPct: treadTolPct },
            sortBy: sortKey,
            results,
        });
    } catch (err) { next(err); }
});

// --- OE tire size library upload/download (oe_tiresize) ---
// Same "base64 .xlsx in the JSON body" shape as /vehicle-lookup/import, and
// the same buffer-download shape as /vehicle-lookup/export — see
// utils/oeTireSizeExcel.js. Upload is insert-only (a duplicate width/
// aspect/rim is left exactly as it is, never overwritten). Upload and download
// are each their own per-user permission (plus-size.upload / plus-size.download),
// granted under Reporting & Data Export, where the buttons now live.
plusSizeRouter.post("/oe-tiresize/import", requirePermission("plus-size.upload"), async (req, res, next) => {
    try {
        const { fileBase64, fileName } = req.body;
        if (!fileBase64 || typeof fileBase64 !== "string") {
            return res.status(400).json({ message: "fileBase64 (the .xlsx file, base64-encoded) is required." });
        }
        const buffer = Buffer.from(fileBase64, "base64");
        const result = await importOeTireSizeWorkbook(buffer, { fileName });
        res.json(result);
    } catch (err) { next(err); }
});

plusSizeRouter.get("/oe-tiresize/export", requirePermission("plus-size.download"), async (req, res, next) => {
    try {
        const rows = await fetchAllOeTireSizesForExport();
        const buffer = buildOeTireSizeWorkbook(rows);
        res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        res.setHeader("Content-Disposition", `attachment; filename="oe-tiresize-${Date.now()}.xlsx"`);
        res.send(buffer);
    } catch (err) { next(err); }
});

plusSizeRouter.post("/save", async (req, res, next) => {
    try {
        const { oe, match, tolerances, summary } = req.body;
        if (!oe || !match) {
            return res.status(400).json({ message: "oe and match are required." });
        }
        const activity = await RecentActivity.create({
            type: "plus-size",
            data: { oe, match, tolerances },
            summary:
                summary ||
                `${oe.width}/${oe.aspect}R${oe.rim} → ${match.width}/${match.aspect}R${match.rim} (${match.label || "plus-size match"})`,
            createdBy: req.user._id,
        });
        res.status(201).json({ activity });
    } catch (err) { next(err); }
});

// --- Recent Activity Routes ---
const activityRouter = express.Router();
// Recent activity is shared between users, so having a login is not enough: the
// account must have been granted at least one page.
activityRouter.use(requireAuth, requireAnyPage);

activityRouter.post("/tire-comparison", requirePermission("tire-comparison.save"), async (req, res, next) => {
    try {
        const { tireA, tireB, diffPct, summary } = req.body;
        if (!tireA || !tireB) {
            return res.status(400).json({ message: "tireA and tireB are required." });
        }
        const activity = await RecentActivity.create({
            type: "tire-comparison",
            data: { tireA, tireB, diffPct },
            summary: summary || `${tireA.width}/${tireA.aspect}R${tireA.rim} vs ${tireB.width}/${tireB.aspect}R${tireB.rim}`,
            createdBy: req.user._id,
        });
        res.status(201).json({ activity });
    } catch (err) { next(err); }
});

activityRouter.post("/vehicle-search", async (req, res, next) => {
    try {
        const { year, make, model, type, option, summary } = req.body;
        if (!year || !make || !model) {
            return res.status(400).json({ message: "year, make and model are required." });
        }
        const activity = await RecentActivity.create({
            type: "vehicle-search",
            data: { year, make, model, type, option },
            summary: summary || `${year} ${make} ${model}${type ? ` — ${type}` : ""}`,
            createdBy: req.user._id,
        });
        res.status(201).json({ activity });
    } catch (err) { next(err); }
});

activityRouter.get("/recent", async (req, res, next) => {
    try {
        const limit = Math.min(Number(req.query.limit) || 5, 20);
        const [tireComparisons, vehicleSearches, plusSizeSaves] = await Promise.all([
            RecentActivity.find({ type: "tire-comparison" }).sort({ createdAt: -1 }).limit(limit).lean(),
            RecentActivity.find({ type: "vehicle-search" }).sort({ createdAt: -1 }).limit(limit).lean(),
            RecentActivity.find({ type: "plus-size" }).sort({ createdAt: -1 }).limit(limit).lean(),
        ]);
        res.json({ tireComparisons, vehicleSearches, plusSizeSaves });
    } catch (err) { next(err); }
});

// Cross-feature "did you already save something like this?" lookup, used by
// the Tire Size Calculator / Comparison / Option / Plus Size pages to
// surface matching saved presets, past comparisons and vehicle notes
// (with before/after photos + existing/upgraded engine & tyre spec) right
// under a freshly computed result.
// const SUGGESTION_PAGES = ["tire-calculator", "tire-comparison", "tire-options", "plus-size"]; // hidden: Tire Size Option is switched off
const SUGGESTION_PAGES = ["tire-calculator", "tire-comparison", "plus-size"];
activityRouter.get("/suggestions", requireAnyPermission(...SUGGESTION_PAGES), async (req, res, next) => {
    try {
        const width = Number(req.query.width);
        const aspect = Number(req.query.aspect);
        const rim = Number(req.query.rim);
        if (!width || !aspect || !rim) {
            return res.status(400).json({ message: "width, aspect and rim are required." });
        }

        const [comparisons, plusSizeSaves, vehicles] = await Promise.all([
            // Hidden: Tire Size Option presets are switched off, so they are no longer looked up.
            // TireOption.find({ width, aspect, rim }).select("-customer").limit(6).lean(),
            RecentActivity.find({
                type: "tire-comparison",
                $or: [
                    { "data.tireA.width": width, "data.tireA.aspect": aspect, "data.tireA.rim": rim },
                    { "data.tireB.width": width, "data.tireB.aspect": aspect, "data.tireB.rim": rim },
                ],
            })
                .sort({ createdAt: -1 })
                .limit(6)
                .lean(),
            RecentActivity.find({
                type: "plus-size",
                $or: [
                    { "data.oe.width": width, "data.oe.aspect": aspect, "data.oe.rim": rim },
                    { "data.match.width": width, "data.match.aspect": aspect, "data.match.rim": rim },
                ],
            })
                .sort({ createdAt: -1 })
                .limit(6)
                .lean(),
            // Vehicle notes are the Vehicle Notes page's data: only returned to
            // users who hold that page, and never with the internal staff notes,
            // customer link or creator (this used to send the raw documents to any
            // logged-in user).
            hasPermission(req.access, "vehicle-notes")
                ? VehicleNote.find({
                    $or: [
                        { "existingSpec.tyre.width": width, "existingSpec.tyre.aspect": aspect, "existingSpec.tyre.rim": rim },
                        { "upgradedSpec.tyre.width": width, "upgradedSpec.tyre.aspect": aspect, "upgradedSpec.tyre.rim": rim },
                    ],
                })
                    .select("-staffNotes -customer -createdBy")
                    .limit(6)
                    .lean()
                : [],
        ]);

        // `presets` is kept (always empty) so the response shape the client reads doesn't change.
        res.json({ presets: [], comparisons, plusSizeSaves, vehicles });
    } catch (err) { next(err); }
});

// --- Dashboard Routes ---
const dashboardRouter = express.Router();
dashboardRouter.use(requireAuth, requirePermission("dashboard"));

dashboardRouter.get("/summary", requireAuth, async (req, res, next) => {
    try {
        const [
            totalUsers,
            totalVehicles,
            // tirePresets, // hidden: "Tire presets" tile is switched off
            roleAgg,
            recentVehicles,
            recentTireComparisons,
            recentVehicleSearches,
            recentPlusSizeSaves,
            reportsTotal,
            reportsLast7Days,
        ] = await Promise.all([
            User.countDocuments(),
            VehicleNote.countDocuments(),
            // TireOption.countDocuments(), // hidden: "Tire presets" tile is switched off
            User.aggregate([{ $group: { _id: "$role", count: { $sum: 1 } } }]),
            VehicleNote.find().sort({ createdAt: -1 }).limit(5).select("name make type model"),
            RecentActivity.find({ type: "tire-comparison" }).sort({ createdAt: -1 }).limit(5).lean(),
            RecentActivity.find({ type: "vehicle-search" }).sort({ createdAt: -1 }).limit(5).lean(),
            RecentActivity.find({ type: "plus-size" }).sort({ createdAt: -1 }).limit(5).lean(),
            RecentActivity.countDocuments(),
            RecentActivity.countDocuments({ createdAt: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) } }),
        ]);

        const usersByRole = { admin: 0, staff: 0, guest: 0 };
        roleAgg.forEach((r) => {
            if (r._id in usersByRole) {
                usersByRole[r._id] = r.count;
            }
        });

        // Each dashboard tile has its own permission (dashboard.tile.*). The
        // data behind a tile is only sent to users who may see that tile —
        // hiding a card in the UI alone would still leave its numbers in the
        // API response.
        const can = (tile) => hasPermission(req.access, `dashboard.tile.${tile}`);
        const summary = {};

        if (can("total-users")) summary.totalUsers = totalUsers;
        if (can("vehicle-notes")) summary.totalVehicles = totalVehicles;
        // if (can("tire-presets")) summary.tirePresets = tirePresets; // hidden: "Tire presets" tile is switched off
        if (can("users-by-role")) summary.usersByRole = usersByRole;
        if (can("recent-vehicles")) summary.recentVehicles = recentVehicles;
        if (can("recent-comparisons")) summary.recentTireComparisons = recentTireComparisons;
        if (can("recent-vehicle-searches")) summary.recentVehicleSearches = recentVehicleSearches;
        if (can("recent-plus-size")) summary.recentPlusSizeSaves = recentPlusSizeSaves;
        if (can("reports")) summary.reportsSummary = { totalActivity: reportsTotal, last7Days: reportsLast7Days };

        // The Tire showroom previews the most recently compared size. It gets its
        // own field so it doesn't depend on (or expose) the comparisons list.
        if (can("tire-showroom")) {
            const latest = recentTireComparisons[0]?.data;
            const tire = latest?.tireB || latest?.tireA;
            if (tire?.width && tire?.rim) {
                summary.showroomTire = { width: tire.width, aspect: tire.aspect, rim: tire.rim };
            }
        }

        res.json(summary);
    } catch (err) { next(err); }
});

// --- Role Routes ---
const roleRouter = express.Router();
roleRouter.use(requireAuth);

roleRouter.get("/", requireAuth, async (req, res, next) => {
    try {
        const roles = await Role.find()
            .select("role_key role_name is_system -_id")
            .sort({ createdAt: 1 })
            .lean();

        res.json({ roles });
    } catch (err) {
        next(err);
    }
});

roleRouter.post("/", requirePermission("user-management"), async (req, res, next) => {
    try {
        const { role_key, role_name } = req.body;

        if (!isString(role_key) || !isString(role_name) || !role_key.trim() || !role_name.trim()) {
            return res.status(400).json({ message: "role_key and role_name are required." });
        }

        const formattedKey = role_key.toLowerCase().replace(/\s+/g, '_');

        const existing = await Role.findOne({ role_key: formattedKey });
        if (existing) {
            return res.status(409).json({ message: "A role with this key already exists." });
        }

        const role = await Role.create({ role_key: formattedKey, role_name });
        res.status(201).json({ role });
    } catch (err) {
        next(err);
    }
});

// --- Navigation Routes ---
const navigationRouter = express.Router();
navigationRouter.use(requireAuth);

navigationRouter.get("/", (req, res, next) => {
    try {
        res.json({ nav: NAV_PAGES });
    } catch (err) {
        next(err);
    }
});

// --- Application Guide Routes ---
const appGuideRouter = express.Router();
appGuideRouter.use(requireAuth);

// The Tech Data CSV download / upload (GET /export, POST /import) is the one
// exception: those buttons now live on Reporting & Data Export, so they are
// guarded only by their own element permission (tech-data.csv-tab, which sits
// under "reports") and skip this page-level guard.
const appGuidePageGuard = requireAnyPermission("application-guide", "tech-data");
const isTechDataCsvTransfer = (req) =>
    (req.method === "GET" && req.path === "/export") || (req.method === "POST" && req.path === "/import");
appGuideRouter.use((req, res, next) => (isTechDataCsvTransfer(req) ? next() : appGuidePageGuard(req, res, next)));
const APP_GUIDE_CACHE_TTL_SECONDS = Number(process.env.APP_GUIDE_CACHE_TTL_SECONDS) || 3600;

appGuideRouter.get("/years", async (req, res, next) => {
    try {
        const years = await cached("app-guide:years", APP_GUIDE_CACHE_TTL_SECONDS, () =>
            AppGuide.distinct("txtYear").then((y) => y.filter(Boolean).sort().reverse())
        );
        res.json({ years });
    } catch (err) { next(err); }
});

appGuideRouter.get("/makes", async (req, res, next) => {
    try {
        const { year } = req.query;
        if (!year) return res.status(400).json({ message: "year is required." });
        const makes = await cached(`app-guide:makes:${year}`, APP_GUIDE_CACHE_TTL_SECONDS, () =>
            AppGuide.distinct("txtMake", { txtYear: year }).then((m) => m.filter(Boolean).sort())
        );
        res.json({ makes });
    } catch (err) { next(err); }
});

appGuideRouter.get("/models", async (req, res, next) => {
    try {
        const { year, make } = req.query;
        if (!year || !make) return res.status(400).json({ message: "year and make are required." });
        const models = await cached(`app-guide:models:${year}:${make}`, APP_GUIDE_CACHE_TTL_SECONDS, () =>
            AppGuide.distinct("txtModel", { txtYear: year, txtMake: make }).then((m) => m.filter(Boolean).sort())
        );
        res.json({ models });
    } catch (err) { next(err); }
});

appGuideRouter.get("/types", async (req, res, next) => {
    try {
        const { year, make, model } = req.query;
        if (!year || !make || !model) return res.status(400).json({ message: "year, make and model are required." });
        const types = await cached(`app-guide:types:${year}:${make}:${model}`, APP_GUIDE_CACHE_TTL_SECONDS, async () => {
            const rows = await AppGuide.find({ txtYear: year, txtMake: make, txtModel: model })
                .select("txtType txtOption -_id")
                .lean();
            const seen = new Set();
            return rows
                .map((r) => ({ type: r.txtType, option: r.txtOption }))
                .filter((r) => {
                    const k = `${r.type}|${r.option}`;
                    if (seen.has(k)) return false;
                    seen.add(k);
                    return true;
                });
        });
        res.json({ types });
    } catch (err) { next(err); }
});

appGuideRouter.get("/fitment", async (req, res, next) => {
    try {
        const { year, make, model, type, option } = req.query;
        if (!year || !make || !model || !type) {
            return res.status(400).json({ message: "year, make, model and type are required." });
        }
        const query = { txtYear: year, txtMake: make, txtModel: model, txtType: type };
        if (option) query.txtOption = option;

        const cacheKey = `app-guide:fitment:${year}:${make}:${model}:${type}:${option || ""}`;
        const fitment = await cached(cacheKey, APP_GUIDE_CACHE_TTL_SECONDS, () =>
            AppGuide.find(query).lean()
        );
        res.json({ fitment });
    } catch (err) { next(err); }
});

const TECH_DATA_CSV_COLUMNS = [
    { key: "txtYear", label: "Year" },
    { key: "txtMake", label: "Make" },
    { key: "txtModel", label: "Model" },
    { key: "txtType", label: "Type" },
    { key: "txtOption", label: "Option" },
    { key: "txtTireSize", label: "Tire Size" },
    { key: "txtOptTireSize", label: "Optional Tire Size" },
    { key: "txtBolt", label: "Bolt Pattern" },
    { key: "txtLug", label: "Lug" },
    { key: "txtHub", label: "Hub Bore" },
    { key: "txtOffset", label: "Offset" },
    { key: "minOffset", label: "Min Offset" },
    { key: "maxOffset", label: "Max Offset" },
    { key: "minOffsetRear", label: "Min Offset Rear" },
    { key: "maxOffsetRear", label: "Max Offset Rear" },
    { key: "wheelCode", label: "Wheel Code" },
    { key: "bigBrake", label: "Big Brake" },
];

// The Tech Data CSV download / upload buttons (on Reporting & Data Export): both
// directions need the same permission.
appGuideRouter.get("/export", requirePermission("tech-data.csv-tab"), async (req, res, next) => {
    try {
        const { year, make, model } = req.query;
        const query = {};
        if (year) query.txtYear = year;
        if (make) query.txtMake = make;
        if (model) query.txtModel = model;

        const rows = await AppGuide.find(query).limit(20000).lean();
        const csv = toCsv(TECH_DATA_CSV_COLUMNS, rows);

        res.setHeader("Content-Type", "text/csv");
        res.setHeader("Content-Disposition", `attachment; filename="tech-data-export-${Date.now()}.csv"`);
        res.send(csv);
    } catch (err) { next(err); }
});

appGuideRouter.post("/import", requirePermission("tech-data.csv-tab"), async (req, res, next) => {
    try {
        const { csv } = req.body;
        if (!csv || typeof csv !== "string") {
            return res.status(400).json({ message: "csv (raw CSV text) is required." });
        }

        const labelToKey = Object.fromEntries(TECH_DATA_CSV_COLUMNS.map((c) => [c.label, c.key]));
        const rows = parseCsv(csv);

        let processed = 0;
        let skipped = 0;
        const batch = [];

        for (const row of rows) {
            const doc = {};
            for (const [label, value] of Object.entries(row)) {
                const key = labelToKey[label.trim()];
                if (!key) continue;
                if (value === "" || value === undefined || value === null) continue;
                doc[key] = value.trim();
            }

            if (!doc.txtYear || !doc.txtMake || !doc.txtModel || !doc.txtType) {
                skipped++;
                continue;
            }

            batch.push({
                updateOne: {
                    filter: {
                        txtYear: doc.txtYear,
                        txtMake: doc.txtMake,
                        txtModel: doc.txtModel,
                        txtType: doc.txtType,
                        txtOption: doc.txtOption || "",
                    },
                    update: { $set: doc },
                    upsert: true,
                },
            });
            processed++;
        }

        if (batch.length) {
            await AppGuide.bulkWrite(batch, { ordered: false });
            await invalidatePrefix("app-guide:");
        }

        res.json({ processed, skipped, total: rows.length });
    } catch (err) { next(err); }
});

// --- Reporting & Data Export Routes ---
const reportsRouter = express.Router();
reportsRouter.use(requireAuth, requirePermission("reports"));

const parseDateRange = (req) => {
    const { from, to } = req.query;
    const range = {};
    if (from) range.$gte = new Date(from);
    if (to) {
        const end = new Date(to);
        end.setHours(23, 59, 59, 999);
        range.$lte = end;
    }
    return Object.keys(range).length ? range : null;
};

reportsRouter.get("/summary", async (req, res, next) => {
    try {
        const range = parseDateRange(req);
        const createdAtFilter = range ? { createdAt: range } : {};

        const [vehiclesAdded, tireComparisons, vehicleSearches /*, tirePresetsAdded // hidden: Tire Size Option is switched off */] = await Promise.all([
            VehicleNote.countDocuments(createdAtFilter),
            RecentActivity.countDocuments({ type: "tire-comparison", ...createdAtFilter }),
            RecentActivity.countDocuments({ type: "vehicle-search", ...createdAtFilter }),
            // TireOption.countDocuments(createdAtFilter), // hidden: Tire Size Option is switched off
        ]);

        res.json({
            range: { from: req.query.from || null, to: req.query.to || null },
            vehiclesAdded,
            tireComparisons,
            vehicleSearches,
            // tirePresetsAdded, // hidden: Tire Size Option is switched off
        });
    } catch (err) { next(err); }
});

const REPORT_EXPORTERS = {
    vehicles: {
        columns: [
            { key: "name", label: "Name" },
            { key: "make", label: "Make" },
            { key: "model", label: "Model" },
            { key: "type", label: "Type" },
            { key: "submodel", label: "Submodel" },
            { key: (r) => (r.modification || []).join(", "), label: "Modification" },
            { key: (r) => (r.accessories || []).join(", "), label: "Accessories" },
            { key: "frontTireSize", label: "Front Tire Size" },
            { key: "rearTireSize", label: "Rear Tire Size" },
            { key: "frontWheelSize", label: "Front Wheel Size" },
            { key: "rearWheelSize", label: "Rear Wheel Size" },
            { key: "frontWheelOffset", label: "Front Wheel Offset" },
            { key: "rearWheelOffset", label: "Rear Wheel Offset" },
            { key: "description", label: "Description" },
            { key: "year", label: "Year" },
            { key: (r) => (r.eventDate ? new Date(r.eventDate).toISOString() : ""), label: "Event Date" },
            { key: (r) => (r.createdAt ? new Date(r.createdAt).toISOString() : ""), label: "Created At" },
        ],
        fetch: (filter) => VehicleNote.find(filter).sort({ createdAt: -1 }).lean(),
    },
    "tire-comparisons": {
        columns: [
            { key: "summary", label: "Comparison" },
            { key: (r) => r.data?.diffPct ?? "", label: "Speedo Diff %" },
            { key: (r) => (r.createdAt ? new Date(r.createdAt).toISOString() : ""), label: "Created At" },
        ],
        fetch: (filter) => RecentActivity.find({ type: "tire-comparison", ...filter }).sort({ createdAt: -1 }).lean(),
    },
    "vehicle-searches": {
        columns: [
            { key: "summary", label: "Vehicle Search" },
            { key: (r) => (r.createdAt ? new Date(r.createdAt).toISOString() : ""), label: "Created At" },
        ],
        fetch: (filter) => RecentActivity.find({ type: "vehicle-search", ...filter }).sort({ createdAt: -1 }).lean(),
    },
    // Hidden: Tire Size Option is switched off, so its CSV export is no longer offered.
    // "tire-options": {
    //     columns: [
    //         { key: "label", label: "Preset" },
    //         { key: "width", label: "Width" },
    //         { key: "aspect", label: "Aspect" },
    //         { key: "rim", label: "Rim" },
    //         { key: (r) => (r.createdAt ? new Date(r.createdAt).toISOString() : ""), label: "Created At" },
    //     ],
    //     fetch: (filter) => TireOption.find(filter).sort({ createdAt: -1 }).lean(),
    // },
};

reportsRouter.get("/export", requirePermission("reports.download"), async (req, res, next) => {
    try {
        const { type } = req.query;
        const exporter = REPORT_EXPORTERS[type];
        if (!exporter) {
            return res.status(400).json({ message: `Unknown report type. Use one of: ${Object.keys(REPORT_EXPORTERS).join(", ")}` });
        }

        const range = parseDateRange(req);
        const rows = await exporter.fetch(range ? { createdAt: range } : {});
        const csv = toCsv(exporter.columns, rows);

        res.setHeader("Content-Type", "text/csv");
        res.setHeader("Content-Disposition", `attachment; filename="${type}-report-${Date.now()}.csv"`);
        res.send(csv);
    } catch (err) { next(err); }
});

// ==========================================
// MOUNT ROUTERS — order matters, top to bottom
// ==========================================
//  1. PUBLIC:  /health (registered above) and /auth (login, register, forgot /
//     reset password). Tiny body limit: these accept anonymous callers.
//  2. THE GATE: app.use(requireAuth). EVERYTHING mounted below it needs a valid
//     login (Postman, Insomnia, curl, a browser address bar — all get 401 without
//     one). This is deny-by-default: a router or route added later is protected
//     automatically, it can't be "forgotten". Each router then adds its own
//     authorization (requirePermission / requireAnyPermission / role checks).
//  3. Only authenticated callers reach the 50 MB JSON parser and /uploads.
app.use("/auth", express.json({ limit: process.env.AUTH_BODY_LIMIT || "10kb" }), ensureBody, rejectOperatorKeys, authRouter);

// Browsers POST Content-Security-Policy violation reports here. Public on purpose
// (the browser, not the app, sends them, with no token); 20 kb body limit, logged only.
app.use(cspReportRouter);

app.use(requireAuth);

// One-time ticket for the live-update WebSocket (/ws): permission changes, background
// save progress... The browser can't send an Authorization header on a WebSocket, so
// it trades its normal login for a random 30-second ticket here and puts that in the
// ws:// URL instead. Needs a login only - NOT a page permission - because a person
// whose access was just taken away must still be told so. Registered before the JSON
// parser: it takes no body.
const ticketLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: Number(process.env.WS_TICKET_RATE_LIMIT_MAX) || 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => String(req.user?._id || "anonymous"),
    message: { message: "Too many live-update connection attempts. Please wait a moment." },
});
app.post("/realtime/ticket", ticketLimiter, async (req, res) => {
    try {
        if (!isRedisReady()) return res.status(503).json({ message: "Live updates are unavailable right now." });
        res.set("Cache-Control", "no-store");
        res.json({ ticket: await issueWsTicket(req.user) });
    } catch (err) {
        logToFile(`[Realtime] ticket failed: ${err.message}`);
        res.status(503).json({ message: "Live updates are unavailable right now." });
    }
});

app.use(express.json({ limit: "50mb" }));
app.use(ensureBody);
app.use(rejectOperatorKeys);

// Vehicle photos (stored as files, see utils/vehicleImageStore.js). File names are
// content hashes, so they never change. They are private data: a logged-in user
// with access to at least one page may read them. PROTECT_UPLOADS=false switches
// that check off, as a temporary rollback while the client is being updated.
// `private` stops proxies/CDNs from caching photos for other people; the browser
// can still cache them. A plain <img src> can't send the Authorization header, so
// the client has to fetch photos with it (fetch -> blob URL).
// (nginx's `location /uploads/` proxies here.)
if (process.env.PROTECT_UPLOADS !== "false") {
    app.use("/uploads", requireAnyPage);
}
app.use("/uploads", express.static(uploadRoot(), {
    maxAge: "30d",
    immutable: true,
    index: false,
    dotfiles: "deny",
    redirect: false,
    setHeaders: (res) => res.setHeader("Cache-Control", "private, max-age=2592000, immutable"),
}));

app.use("/users", userRouter);
app.use("/permissions", permissionRouter);
app.use("/vehicle-notes", vehicleNoteRouter);
app.use("/customers", customerRouter);
app.use("/saved-comparisons", savedComparisonRouter);
app.use("/vehicle-lookup", vehicleLookupRouter);
// app.use("/tire-options", tireOptionRouter); // hidden: Tire Size Option is switched off (router above is kept; uncomment to bring it back)
app.use("/plus-size", plusSizeRouter);
app.use("/dashboard", dashboardRouter);
app.use("/activity", activityRouter);
app.use("/reports", reportsRouter);
app.use("/roles", roleRouter);
app.use("/app-guide", appGuideRouter);
app.use("/navigation", navigationRouter);

app.use((req, res) => {
    res.status(404).json({ message: "Not found." });
});

app.use(errorHandler);

initializeApp()
    .then(() => {
        const server = app.listen(PORT, () => {
            console.log(`[server] The extremewheel api server is running on port ${PORT}`);
        });

        // Live save progress (WebSocket at /ws) + the Redis queue producer.
        // Neither is allowed to stop the API from starting if Redis is down:
        // saves fall back to being done inline (see dispatchVehicleSave).
        let realtime = null;
        let worker = null;
        connectCache(); // response cache (config/redis.js)
        try {
            getQueue(); // open the producer connection now, not on the first save
            realtime = attachSocketServer(server);
            // RUN_QUEUE_WORKER=false -> run the worker as its own process
            // (`node workers/vehicleNoteWorker.js`) instead of inside the API.
            if (process.env.RUN_QUEUE_WORKER !== "false") worker = startVehicleNoteWorker();
        } catch (err) {
            logToFile(`[App] ❌ Background saving could not start (${err.message}) — saves will run inline`);
        }

        let stopping = false;
        const shutdown = async (signal) => {
            if (stopping) return;
            stopping = true;
            logToFile(`[App] ${signal} received — shutting down`);
            // Let the worker finish the save it is in the middle of.
            await Promise.allSettled([worker?.close(), realtime?.close()]);
            await closeQueue();
            server.close(() => process.exit(0));
            setTimeout(() => process.exit(0), 10000).unref();
        };
        process.on("SIGTERM", () => shutdown("SIGTERM"));
        process.on("SIGINT", () => shutdown("SIGINT"));
    })
    .catch((err) => {
        console.error("[server] failed to start:", err.message);
        process.exit(1);
    });