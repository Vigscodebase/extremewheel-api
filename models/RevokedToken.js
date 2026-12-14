import mongoose from "mongoose";

// One row per token that was logged out before its natural expiry. MongoDB's
// TTL index deletes each row automatically once the token would have expired
// anyway, so this collection never grows beyond "tokens logged out in the last 12h".
const revokedTokenSchema = new mongoose.Schema({
    jti: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true },
});

revokedTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model("RevokedToken", revokedTokenSchema);