import mongoose, { Document, Schema } from "mongoose";

export enum DeletionStatus {
  ACTIVE = 'ACTIVE',
  PENDING_DELETION = 'PENDING_DELETION'
}
export interface Location {
  type: "Point";
  coordinates: [number, number]; // [lng, lat]
  country: string;
  city: string;
  street?: string;
  houseNumber?: string;
}

export interface Preferences {
  aboutMe?: string;
  selectedLanguages?: string[];
  smoking?: string[];
  educationalLevel?: string[];
  children?: string[];
  drinking?: string[];
  pets?: string[];
  interests?: string[];
}

export interface ProfileDocument extends Document {
  _id: string;
  device_id?: string;
  isProfileComplete: boolean;
  name: string;
  dateOfBirth: Date;
  location: Location;
  zodiacSign: string;
  photos?: string[];
  gender: string;
  reasons: string[];
  preferences?: Preferences;
  friendsAgeMin?: number;
  friendsAgeMax?: number;
  friendsDistance?: number;
  reportCount: number;
  deletionStatus: DeletionStatus;
  deletionRequestedAt?: Date;
}

const profileSchema = new Schema<ProfileDocument>(
  {
    _id: { type: String, required: true },
    device_id:{type:String, index:true },
    isProfileComplete: { type: Boolean, default: false},
    name: { type: String, required: true },
    dateOfBirth: { type: Date, required: true },
    zodiacSign: { type: String },
    location: {
      type: { type: String, enum: ["Point"], default: "Point" },
      coordinates: { type: [Number], default: undefined }, // [lng, lat]
      country: { type: String },
      city: { type: String },
      street: { type: String },
      houseNumber: { type: String },
    },
    photos: { type: [String], default: [] },
    gender: { type: String },
    reasons: { type: [String], default: [] },
    preferences: {
      aboutMe: { type: String },
      selectedLanguages: { type: [String], default: [] },
      smoking: { type: [String], default: [] },
      educationalLevel: { type: [String], default: [] },
      children: { type: [String], default: [] },
      drinking: { type: [String], default: [] },
      pets: { type: [String], default: [] },
      interests: { type: [String], default: [] },
    },
    friendsAgeMin: { type: Number, default: 18 },
    friendsAgeMax: { type: Number, default: 60 },
    friendsDistance: { type: Number, default: 50 },
    reportCount: { type: Number, default: 0 },
    deletionStatus: { type: String, enum: DeletionStatus, default: DeletionStatus.ACTIVE },
    deletionRequestedAt: { type: Date },
  },
  { timestamps: true }
);

const Profile = mongoose.model<ProfileDocument>("Profile", profileSchema);

export default Profile;
