import { User } from "firebase/auth";
import { doc, getDoc, serverTimestamp, setDoc, updateDoc } from "firebase/firestore";

import { movePrivateFields, savePrivateContact } from "@/domains/user/services/privateContactService";
import { firestore } from "@/configs/firebase";

type ProfileExtras = {
  displayName?: string | null;
  photoURL?: string | null;
  email?: string | null;
};

/**
 * Ensure a user document exists/updates in Firestore.
 * - If user exists: updates lastLoginAt and syncs basic info.
 * - If user is new: creates document with createdAt.
 */
export async function upsertUserProfile(
  user: User,
  extras: ProfileExtras = {}
) {
  const userRef = doc(firestore, "users", user.uid);
  const userSnap = await getDoc(userRef);

  const email = user.email ?? extras.email ?? "";
  const defaultName = email.split("@")[0] || "User";

  if (userSnap.exists()) {
    const existing = userSnap.data() ?? {};
    await movePrivateFields(user.uid, existing);

    const updates: Record<string, any> = {
      lastLoginAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    const displayName =
      extras.displayName ?? (existing.displayName ? undefined : user.displayName ?? defaultName);
    const photoURL = extras.photoURL ?? (existing.photoURL ? undefined : user.photoURL);
    if (displayName) updates.displayName = displayName;
    if (photoURL) updates.photoURL = photoURL;

    await updateDoc(userRef, updates);
  } else {
    // Create new user with new Schema
    await setDoc(userRef, {
      uid: user.uid,
      displayName: extras.displayName ?? user.displayName ?? defaultName,
      photoURL: extras.photoURL ?? user.photoURL ?? null,
      lastLoginAt: serverTimestamp(),
      username: email.split("@")[0] || user.uid, // Simple default username
      roles: {
        isArtist: false,
        isAdmin: false,
      },
      stats: {
        followers: 0,
        following: 0,
        artworks: 0,
        sold: 0,
      },
      bio: "",
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }

  if (email) await savePrivateContact(user.uid, { email });
}
