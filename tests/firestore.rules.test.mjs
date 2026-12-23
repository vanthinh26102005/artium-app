import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, test } from "node:test";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from "@firebase/rules-unit-testing";
import {
  addDoc,
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  increment,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";

let env;
let seller;
let buyer;
let anonymous;

before(async () => {
  env = await initializeTestEnvironment({
    projectId: "demo-artium",
    firestore: { rules: readFileSync("firestore.rules", "utf8") },
  });
  seller = env.authenticatedContext("seller").firestore();
  buyer = env.authenticatedContext("buyer").firestore();
  anonymous = env.unauthenticatedContext().firestore();
});

after(() => env.cleanup());

const asServer = (work) => env.withSecurityRulesDisabled((context) => work(context.firestore()));

const invoice = (extra = {}) => ({
  status: "sent",
  isActive: true,
  sellerId: "seller",
  items: [{ artworkId: "art", quantity: 1, unitPrice: 100 }],
  currency: "USD",
  totals: { subtotal: 100, total: 100 },
  ...extra,
});

beforeEach(async () => {
  await env.clearFirestore();
  await asServer(async (db) => {
    const user = { roles: { isArtist: true, isAdmin: false }, stats: { followers: 2, following: 0 } };
    await setDoc(doc(db, "users/seller"), { displayName: "Seller", ...user });
    await setDoc(doc(db, "users/buyer"), { displayName: "Buyer", ...user });
    await setDoc(doc(db, "users/seller/private/contact"), { email: "s@example.com" });
    await setDoc(doc(db, "users/admin"), { displayName: "Admin", isAdmin: true });
    await setDoc(doc(db, "artworks/art"), {
      artistId: "seller",
      authorId: "seller",
      price: "USD $100",
      status: "for_sale",
      metrics: { likes: 0, views: 0 },
    });
    await setDoc(doc(db, "artworks/lot"), {
      artistId: "seller",
      saleMode: "auction",
      auctionId: "x",
      status: "on_auction",
    });
    await setDoc(doc(db, "posts/post"), {
      authorId: "seller",
      authorSnapshot: { id: "seller" },
      content: "hello",
      metrics: { likes: 0, comments: 0, shares: 0 },
    });
    await setDoc(doc(db, "invoices/open"), invoice({ buyerId: "buyer" }));
    await setDoc(doc(db, "invoices/paid"), invoice({ buyerId: "buyer", status: "paid" }));
    await setDoc(doc(db, "invoices/won"), invoice({ buyerId: "buyer", source: "auction" }));
  });
});

test("buyers cannot change the price or mark an invoice as paid", async () => {
  const ref = doc(buyer, "invoices/open");
  await assertFails(updateDoc(ref, { totals: { total: 1 } }));
  await assertFails(updateDoc(ref, { payment: { status: "paid" } }));
  await assertFails(updateDoc(ref, { paidAt: serverTimestamp() }));
  await assertFails(updateDoc(ref, { status: "paid" }));
  await assertFails(deleteDoc(ref));
  await assertSucceeds(
    updateDoc(ref, {
      deliveryMethod: "seller",
      shippingAddress: { city: "Hue" },
      status: "sent",
      updatedAt: serverTimestamp(),
    })
  );
});

test("sellers manage open invoices but not paid or auction ones", async () => {
  await assertSucceeds(updateDoc(doc(seller, "invoices/open"), { sentCount: increment(1) }));
  await assertFails(updateDoc(doc(seller, "invoices/open"), { payment: { status: "paid" } }));
  await assertFails(updateDoc(doc(seller, "invoices/won"), { totals: { total: 999 } }));
  await assertFails(deleteDoc(doc(seller, "invoices/paid")));
  await assertFails(deleteDoc(doc(seller, "invoices/won")));
  await assertSucceeds(deleteDoc(doc(seller, "invoices/open")));
});

test("invoices are created by their seller or their buyer", async () => {
  const invoices = (db) => collection(db, "invoices");
  await assertSucceeds(addDoc(invoices(seller), invoice({ status: "draft" })));
  await assertSucceeds(addDoc(invoices(buyer), invoice({ status: "draft", buyerId: "buyer" })));
  await assertFails(addDoc(invoices(buyer), invoice()));
  await assertFails(addDoc(invoices(buyer), invoice({ buyerId: "buyer", source: "auction" })));
  await assertFails(addDoc(invoices(buyer), invoice({ buyerId: "buyer", payment: {} })));
  await assertSucceeds(getDocs(query(invoices(seller), where("sellerId", "==", "seller"))));
  await assertFails(getDocs(query(invoices(buyer), where("sellerId", "==", "seller"))));
});

test("nobody can make themselves admin", async () => {
  const ref = doc(buyer, "users/buyer");
  await assertFails(updateDoc(ref, { isAdmin: true }));
  await assertFails(updateDoc(ref, { "roles.isAdmin": true }));
  await assertFails(updateDoc(ref, { "stats.followers": 1000 }));
  const stranger = env.authenticatedContext("new").firestore();
  await assertFails(setDoc(doc(stranger, "users/new"), { displayName: "N", isAdmin: true }));
  await assertSucceeds(
    setDoc(doc(stranger, "users/new"), {
      displayName: "N",
      roles: { isArtist: false, isAdmin: false },
      stats: { followers: 0, following: 0 },
    })
  );
  await assertSucceeds(setDoc(ref, { displayName: "B", profileCompleted: true }, { merge: true }));
});

test("contact details stay private", async () => {
  await assertFails(getDocs(collection(anonymous, "users")));
  await assertSucceeds(getDoc(doc(buyer, "users/seller")));
  await assertFails(getDoc(doc(buyer, "users/seller/private/contact")));
  await assertSucceeds(getDoc(doc(seller, "users/seller/private/contact")));
  await assertFails(updateDoc(doc(seller, "users/seller"), { email: "s@example.com" }));
});

test("the app can move old public contact details", async () => {
  await asServer((db) =>
    updateDoc(doc(db, "users/buyer"), { email: "b@example.com", phoneNumber: "1" })
  );
  await assertSucceeds(updateDoc(doc(buyer, "users/buyer"), { displayName: "Still works" }));
  const batch = writeBatch(buyer);
  batch.set(doc(buyer, "users/buyer/private/contact"), { email: "b@example.com" }, { merge: true });
  batch.update(doc(buyer, "users/buyer"), { email: deleteField(), phoneNumber: deleteField() });
  await assertSucceeds(batch.commit());
});

const follow = (db, me, target, delta) =>
  runTransaction(db, async (tx) => {
    const targetRef = doc(db, "users", target);
    const followers = (await tx.get(targetRef)).data().stats.followers;
    const follower = doc(db, "users", target, "followers", me);
    const following = doc(db, "users", me, "following", target);
    if (delta > 0) {
      tx.set(follower, { userId: me });
      tx.set(following, { userId: target });
    } else {
      tx.delete(follower);
      tx.delete(following);
    }
    tx.update(targetRef, { "stats.followers": followers + delta });
    tx.update(doc(db, "users", me), { "stats.following": Math.max(0, delta) });
  });

test("follower counts move only with a real follow", async () => {
  await assertFails(updateDoc(doc(buyer, "users/seller"), { "stats.followers": 0 }));
  await assertFails(updateDoc(doc(buyer, "users/seller"), { bannerText: "x" }));
  await assertSucceeds(follow(buyer, "buyer", "seller", 1));
  await assertFails(updateDoc(doc(buyer, "users/seller"), { "stats.followers": 4 }));
  await assertSucceeds(follow(buyer, "buyer", "seller", -1));
});

const like = (db, path, uid, on) => {
  const batch = writeBatch(db);
  const likeRef = doc(db, `${path}/likes/${uid}`);
  if (on) batch.set(likeRef, { createdAt: serverTimestamp() });
  else batch.delete(likeRef);
  batch.update(doc(db, path), { "metrics.likes": increment(on ? 1 : -1) });
  return batch.commit();
};

test("posts can only be edited by their author", async () => {
  const ref = doc(buyer, "posts/post");
  await assertFails(updateDoc(ref, { content: "hacked" }));
  await assertFails(updateDoc(ref, { authorId: "buyer" }));
  await assertFails(updateDoc(ref, { "metrics.likes": 500 }));
  await assertFails(updateDoc(ref, { "metrics.likes": increment(1) }));
  await assertFails(deleteDoc(ref));
  await assertSucceeds(like(buyer, "posts/post", "buyer", true));
  await assertFails(like(buyer, "posts/post", "buyer", true));
  await assertSucceeds(like(buyer, "posts/post", "buyer", false));
  await assertSucceeds(updateDoc(ref, { "metrics.shares": increment(1) }));
  await assertSucceeds(
    updateDoc(doc(seller, "posts/post"), {
      authorSnapshot: { id: "seller", name: "New" },
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    deleteDoc(doc(env.authenticatedContext("admin").firestore(), "posts/post"))
  );
});

test("posts, comments and messages cannot use another name", async () => {
  const post = (uid) => ({
    authorId: uid,
    authorSnapshot: { id: uid },
    content: "x",
    metrics: { likes: 0, comments: 0, shares: 0 },
  });
  await assertSucceeds(addDoc(collection(buyer, "posts"), post("buyer")));
  await assertFails(addDoc(collection(buyer, "posts"), post("seller")));
  const comments = collection(buyer, "posts/post/comments");
  await assertSucceeds(addDoc(comments, { author: { id: "buyer" }, content: "x" }));
  await assertSucceeds(updateDoc(doc(buyer, "posts/post"), { "metrics.comments": increment(1) }));
  await assertFails(addDoc(comments, { author: { id: "seller" }, content: "x" }));

  const chat = doc(buyer, "chats/buyer_seller");
  assert.equal((await assertSucceeds(getDoc(chat))).exists(), false);
  await assertSucceeds(setDoc(chat, { participants: ["buyer", "seller"] }));
  await assertSucceeds(updateDoc(chat, { lastMessage: { text: "hi" } }));
  await assertFails(updateDoc(chat, { participants: ["buyer", "other"] }));
  const messages = collection(chat, "messages");
  await assertSucceeds(addDoc(messages, { text: "hi", user: { _id: "buyer" } }));
  await assertFails(addDoc(messages, { text: "hi", user: { _id: "seller" } }));
  const other = env.authenticatedContext("other").firestore();
  await assertFails(getDoc(doc(other, "chats/buyer_seller")));
});

test("artworks belong to their artist, and auctions lock them", async () => {
  const mine = doc(seller, "artworks/art");
  await assertSucceeds(updateDoc(mine, { status: "sold", isActive: false, folder: "Archive" }));
  await assertSucceeds(updateDoc(mine, { title: "New", price: "USD $120" }));
  await assertFails(updateDoc(mine, { artistId: "buyer" }));
  await assertFails(updateDoc(mine, { auctionId: "x" }));
  await assertFails(updateDoc(doc(seller, "artworks/lot"), { status: "for_sale" }));
  await assertSucceeds(updateDoc(doc(seller, "artworks/lot"), { folder: "Archive" }));
  await assertFails(deleteDoc(doc(seller, "artworks/lot")));

  const theirs = doc(buyer, "artworks/art");
  await assertFails(updateDoc(theirs, { status: "inquire" }));
  await assertFails(updateDoc(theirs, { note: "x" }));
  await assertFails(updateDoc(theirs, { "metrics.views": increment(50) }));
  await assertSucceeds(updateDoc(theirs, { "metrics.views": increment(1) }));
  await assertSucceeds(like(buyer, "artworks/art", "buyer", true));
  await assertSucceeds(like(seller, "artworks/art", "seller", true));
  await assertFails(setDoc(doc(seller, "auctions/x"), { currentBid: 1 }));
  await assertSucceeds(deleteDoc(mine));
});
