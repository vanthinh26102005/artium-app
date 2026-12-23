import { doc, getDoc, collection, query, where, getDocs, limit } from "firebase/firestore";
import { firestore } from "@/configs/firebase";
import { savePrivateContact } from "./privateContactService";

export const getUserProfile = async (uid: string) => {
  try {
    const userRef = doc(firestore, "users", uid);
    const snap = await getDoc(userRef);
    if (snap.exists()) {
      return snap.data();
    }
    return null;
  } catch (error) {
    console.error("Error getting user profile:", error);
    return null;
  }
};

export const updateUserPushToken = async (uid: string, token: string) => {
  try {
    await savePrivateContact(uid, { expoPushToken: token });
  } catch (error) {
    console.error("Error updating push token:", error);
  }
};

export const searchUsers = async (searchTerm: string) => {
  if (!searchTerm || searchTerm.trim().length === 0) return [];
  
  try {
    const usersRef = collection(firestore, "users");
    // Simple prefix search
    const q = query(
      usersRef,
      where("displayName", ">=", searchTerm),
      where("displayName", "<=", searchTerm + "\uf8ff"),
      limit(10)
    );
    
    const snap = await getDocs(q);
    return snap.docs.map(doc => ({ uid: doc.id, ...doc.data() }));
  } catch (error) {
    console.error("Error searching users:", error);
    return [];
  }
};
