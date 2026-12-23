// Moves contact details off the public user profile and lists admin accounts.
// Run once after deploying firestore.rules: node scripts/movePrivateFields.js
const admin = require("firebase-admin");
const fs = require("fs");
const path = require("path");

const FIELDS = ["email", "phoneNumber", "address", "expoPushToken"];

const serviceAccount = JSON.parse(
  fs.readFileSync(path.resolve(process.cwd(), "serviceAccount.json"), "utf8")
);
admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });

async function main() {
  const db = admin.firestore();
  const users = await db.collection("users").get();
  let moved = 0;

  for (const user of users.docs) {
    const data = user.data();
    if (data.isAdmin === true) console.log(`Admin account, check it is expected: ${user.id}`);

    const found = FIELDS.filter((field) => field in data);
    if (!found.length) continue;

    const batch = db.batch();
    batch.set(
      user.ref.collection("private").doc("contact"),
      Object.fromEntries(found.map((field) => [field, data[field]])),
      { merge: true }
    );
    batch.update(
      user.ref,
      Object.fromEntries(found.map((field) => [field, admin.firestore.FieldValue.delete()]))
    );
    await batch.commit();
    moved += 1;
  }
  console.log(`Moved contact details of ${moved}/${users.size} users.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
