import { deleteField, doc, getDoc, setDoc, writeBatch } from "firebase/firestore";
import { firestore } from "@/configs/firebase";

export type PrivateContact = {
  email?: string;
  phoneNumber?: string;
  address?: string;
  expoPushToken?: string;
};

const PRIVATE_FIELDS = ["email", "phoneNumber", "address", "expoPushToken"] as const;

const contactRef = (uid: string) => doc(firestore, "users", uid, "private", "contact");

export const getPrivateContact = async (uid: string): Promise<PrivateContact> =>
  ((await getDoc(contactRef(uid))).data() ?? {}) as PrivateContact;

export const savePrivateContact = (uid: string, contact: PrivateContact) =>
  setDoc(contactRef(uid), contact, { merge: true });

/** Moves contact details that older app versions stored on the public profile. */
export const movePrivateFields = async (uid: string, profile: Record<string, any>) => {
  const legacy = PRIVATE_FIELDS.filter((field) => field in profile);
  if (!legacy.length) return;

  const batch = writeBatch(firestore);
  batch.set(
    contactRef(uid),
    Object.fromEntries(legacy.map((field) => [field, profile[field] ?? ""])),
    { merge: true }
  );
  batch.update(
    doc(firestore, "users", uid),
    Object.fromEntries(legacy.map((field) => [field, deleteField()]))
  );
  await batch.commit();
};
