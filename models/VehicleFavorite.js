import mongoose from "mongoose";

const { Schema, model } = mongoose;

// A user's "favorite" mark on a Vehicle Note.
//
// One row per (user, vehicle). Favorites are personal: each signed-in user has their
// own set, it follows them to any browser or device (it lives here in MongoDB, not in
// a cookie, session or localStorage), and it never changes what other users see.
// The Vehicle Notes list puts the signed-in user's favorites first (see the
// `pinnedIds` option of keysetPage in utils/pagination.js).
//
// A row is removed when the user un-favorites the vehicle, and every row of a vehicle
// is removed when that vehicle is deleted (DELETE /vehicle-notes/:id).
const vehicleFavoriteSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: "User", required: true },
    vehicle: { type: Schema.Types.ObjectId, ref: "VehicleNote", required: true },
  },
  { timestamps: true }
);

// One favorite per user and vehicle (also what makes marking idempotent).
// autoIndex is off (config/db.js): created by scripts/search-indexes.mongosh.js.
vehicleFavoriteSchema.index({ user: 1, vehicle: 1 }, { unique: true, name: "vf_user_vehicle_idx" });
// "All favorites of this user", newest first.
vehicleFavoriteSchema.index({ user: 1, createdAt: -1 }, { name: "vf_user_created_idx" });
// Clean-up when a vehicle is deleted.
vehicleFavoriteSchema.index({ vehicle: 1 }, { name: "vf_vehicle_idx" });

export default model("VehicleFavorite", vehicleFavoriteSchema);
