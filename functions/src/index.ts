import * as functions from "firebase-functions/v1";
import * as admin from "firebase-admin";
import {FieldValue, Timestamp} from "firebase-admin/firestore";
import {onCall, onRequest, HttpsError} from "firebase-functions/v2/https";
import {defineSecret} from "firebase-functions/params";
import {createHmac} from "crypto";
import {Expo, ExpoPushMessage} from "expo-server-sdk";
import {
  applyPromo,
  DEFAULT_USD_TO_VND_RATE,
  isValidWebhook,
  Money,
  parseArtworkPrice,
  toVnd,
} from "./payments";

const expo = new Expo();
const PAYOS_CLIENT_ID = defineSecret("PAYOS_CLIENT_ID");
const PAYOS_API_KEY = defineSecret("PAYOS_API_KEY");
const PAYOS_CHECKSUM_KEY = defineSecret("PAYOS_CHECKSUM_KEY");

admin.initializeApp();
const db = admin.firestore();

type NotificationPayload = {
  type:
    | "like"
    | "comment"
    | "reshare"
    | "auction_outbid"
    | "auction_ended"
    | "auction_won"
    | "event_invite";
  actorId: string;
  actorName: string;
  postId?: string;
  auctionId?: string;
  artworkId?: string;
  eventId?: string;
  message: string;
};

const getUserName = async (uid: string): Promise<string> => {
  try {
    const snap = await db.collection("users").doc(uid).get();
    if (snap.exists) {
      const data = snap.data() || {};
      return (
        data.displayName ||
        data.name ||
        data.username ||
        "Someone"
      );
    }
  } catch (err) {
    console.warn("Failed to fetch user name", err);
  }
  return "Someone";
};

const createNotification = async (
  targetUserId: string,
  payload: NotificationPayload
) => {
  const userRef = db.collection("users").doc(targetUserId);
  const notifRef = userRef.collection("notifications").doc();

  await notifRef.set({
    ...payload,
    createdAt: FieldValue.serverTimestamp(),
    read: false,
  });

  // Logic gửi Push Notification
  try {
    const contactSnap =
      await userRef.collection("private").doc("contact").get();
    const pushToken = contactSnap.data()?.expoPushToken;

    if (pushToken && Expo.isExpoPushToken(pushToken)) {
      const messages: ExpoPushMessage[] = [
        {
          to: pushToken,
          sound: "default",
          title: "Artium",
          body: payload.message,
          data: {...payload},
        },
      ];

      const chunks = expo.chunkPushNotifications(messages);
      for (const chunk of chunks) {
        try {
          await expo.sendPushNotificationsAsync(chunk);
        } catch (error) {
          console.error("Error sending push notification chunk:", error);
        }
      }
    }
  } catch (error) {
    console.error("Error processing push notification:", error);
  }
};

const PAYOS_ENDPOINT = "https://api-merchant.payos.vn/v2/payment-requests";
const PAYOS_LINK_VERSION = 3;

const resolveProjectId = (): string | null => {
  if (process.env.GCLOUD_PROJECT) return process.env.GCLOUD_PROJECT;
  if (process.env.FIREBASE_CONFIG) {
    try {
      const config = JSON.parse(process.env.FIREBASE_CONFIG);
      if (config?.projectId) return config.projectId as string;
    } catch (err) {
      console.warn("Failed to parse FIREBASE_CONFIG", err);
    }
  }
  return null;
};

const buildRedirectUrl = (
  baseUrl: string,
  params: Record<string, string | number | undefined>
) => {
  const url = new URL(baseUrl);
  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined) return;
    url.searchParams.set(key, String(value));
  });
  return url.toString();
};

const buildPayosSignature = (payload: {
  amount: number;
  cancelUrl: string;
  description: string;
  orderCode: number;
  returnUrl: string;
}) => {
  const raw = [
    `amount=${payload.amount}`,
    `cancelUrl=${payload.cancelUrl}`,
    `description=${payload.description}`,
    `orderCode=${payload.orderCode}`,
    `returnUrl=${payload.returnUrl}`,
  ].join("&");
  return createHmac("sha256", PAYOS_CHECKSUM_KEY.value())
    .update(raw)
    .digest("hex");
};

const mapPayosStatus = (status?: string | number) => {
  if (typeof status === "number") {
    if (status === 1) return "paid";
    if (status === 0) return "pending";
  }
  const normalized =
    typeof status === "string" ? status.toLowerCase().trim() : undefined;
  if (!normalized) return null;
  if (normalized === "1") return "paid";
  if (normalized === "0") return "pending";
  if (["paid", "success"].includes(normalized)) return "paid";
  if (["cancel", "canceled", "cancelled"].includes(normalized)) {
    return "canceled";
  }
  if (["failed", "error"].includes(normalized)) return "failed";
  return null;
};

const buildOrderCode = () => {
  const now = Date.now();
  const random = Math.floor(Math.random() * 90) + 10;
  return Number(`${now}${random}`.slice(0, 15));
};

const buildInvoiceNumber = (id: string) => {
  const prefix = id.slice(0, 4).toUpperCase();
  const suffix = id.slice(-8).toUpperCase();
  return `IV-${prefix}-${suffix}`;
};

type AuctionStage = "sketch" | "color" | "final";
type AuctionStatus =
  | "scheduled"
  | "live"
  | "ended"
  | "settled"
  | "cancelled";

type PlaceBidTransactionResult = {
  auctionId: string;
  artworkId?: string;
  currentBid: number;
  topBidderId: string;
  bidCount: number;
};

type CloseAuctionResult = {
  hasWinner: boolean;
  shouldNotifyArtist: boolean;
  artistId?: string;
  topBidderId?: string;
  artworkId?: string;
};

type UserSnapshot = {
  uid: string;
  displayName?: string;
  email?: string;
  photoURL?: string;
};

type WinnerInvoiceResult = {
  invoiceId: string;
  created: boolean;
  artworkId?: string;
  artistId?: string;
  topBidderId?: string;
};

const AUCTION_STAGES: AuctionStage[] = ["sketch", "color", "final"];
const AUCTION_CURRENCIES = ["VND", "USD"];

const isDemoModeEnabled = () => {
  return process.env.FUNCTIONS_EMULATOR === "true" ||
    process.env.ARTIUM_DEMO_MODE === "true";
};

const assertDemoMode = () => {
  if (!isDemoModeEnabled()) {
    throw new HttpsError(
      "permission-denied",
      "Demo actions are only available in emulator/dev mode."
    );
  }
};

const isAuctionStage = (value: unknown): value is AuctionStage => {
  return typeof value === "string" &&
    AUCTION_STAGES.includes(value as AuctionStage);
};

const readRequiredString = (value: unknown, fieldName: string) => {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpsError(
      "invalid-argument",
      `${fieldName} is required.`
    );
  }
  return value.trim();
};

const readOptionalString = (value: unknown) => {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
};

const readPositiveNumber = (value: unknown, fieldName: string) => {
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue) || numberValue <= 0) {
    throw new HttpsError(
      "invalid-argument",
      `${fieldName} must be a positive number.`
    );
  }
  return numberValue;
};

const getRecordNumber = (
  value: Record<string, unknown>,
  keys: string[]
) => {
  for (const key of keys) {
    const candidate = Number(value[key]);
    if (Number.isFinite(candidate)) return candidate;
  }
  return null;
};

const readAuctionDate = (value: unknown, fieldName: string) => {
  let date: Date | null = null;

  if (value instanceof Timestamp) {
    date = value.toDate();
  } else if (value instanceof Date) {
    date = value;
  } else if (typeof value === "number" || typeof value === "string") {
    date = new Date(value);
  } else if (value && typeof value === "object") {
    const recordValue = value as Record<string, unknown>;
    const seconds = getRecordNumber(recordValue, ["seconds", "_seconds"]);
    if (seconds !== null) {
      date = new Date(seconds * 1000);
    }
  }

  if (!date || Number.isNaN(date.getTime())) {
    throw new HttpsError(
      "invalid-argument",
      `${fieldName} must be a valid date.`
    );
  }

  return date;
};

const getUserSnapshot = async (uid: string): Promise<UserSnapshot> => {
  let data: admin.firestore.DocumentData = {};
  try {
    const snap = await db.collection("users").doc(uid).get();
    data = snap.data() || {};
  } catch (err) {
    console.warn("Failed to fetch user document", err);
  }

  try {
    const authUser = await admin.auth().getUser(uid);
    return {
      uid,
      displayName:
        readOptionalString(data.displayName) ||
        readOptionalString(data.name) ||
        readOptionalString(data.username) ||
        readOptionalString(authUser.displayName),
      email: authUser.email || undefined,
      photoURL:
        readOptionalString(data.photoURL) ||
        readOptionalString(data.avatar) ||
        readOptionalString(data.avatarUrl) ||
        authUser.photoURL ||
        undefined,
    };
  } catch {
    return {
      uid,
      displayName:
        readOptionalString(data.displayName) ||
        readOptionalString(data.name) ||
        readOptionalString(data.username),
      photoURL:
        readOptionalString(data.photoURL) ||
        readOptionalString(data.avatar) ||
        readOptionalString(data.avatarUrl),
    };
  }
};

const resolveFirstArtworkImage = (
  images: unknown
): string | undefined => {
  if (!Array.isArray(images)) return undefined;
  for (const item of images) {
    if (typeof item === "string" && item.trim()) return item.trim();
    if (item && typeof item === "object") {
      const record = item as Record<string, unknown>;
      const value =
        readOptionalString(record.uri) ||
        readOptionalString(record.url) ||
        readOptionalString(record.image) ||
        readOptionalString(record.imageUrl);
      if (value) return value;
    }
  }
  return undefined;
};

const getInvoiceAuctionId = (
  invoiceData: admin.firestore.DocumentData
) => {
  const source = readOptionalString(invoiceData.source) ||
    readOptionalString(invoiceData.type);
  const auctionId = readOptionalString(invoiceData.auctionId);
  return source === "auction" && auctionId ? auctionId : null;
};

const collectInvoiceArtworkIds = (
  invoiceData: admin.firestore.DocumentData
) => {
  const artworkIds = new Set<string>();
  const directArtworkId = readOptionalString(invoiceData.artworkId);
  if (directArtworkId) {
    artworkIds.add(directArtworkId);
  }
  if (Array.isArray(invoiceData.items)) {
    invoiceData.items.forEach((item: {artworkId?: string}) => {
      if (item?.artworkId) {
        artworkIds.add(String(item.artworkId));
      }
    });
  }
  return artworkIds;
};

const addPaidInvoiceSettlement = (
  batch: FirebaseFirestore.WriteBatch,
  invoiceRef: FirebaseFirestore.DocumentReference,
  invoiceData: admin.firestore.DocumentData,
  invoiceUpdate: Record<string, unknown> = {}
) => {
  batch.update(invoiceRef, {
    ...invoiceUpdate,
    "payment.status": "paid",
    "payment.paidAt": FieldValue.serverTimestamp(),
    "status": "paid",
    "isActive": false,
    "paidAt": FieldValue.serverTimestamp(),
  });

  const auctionId = getInvoiceAuctionId(invoiceData);
  if (auctionId) {
    batch.update(db.collection("auctions").doc(auctionId), {
      status: "settled",
      settledAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  }

  collectInvoiceArtworkIds(invoiceData).forEach((artworkId) => {
    batch.update(db.collection("artworks").doc(artworkId), {
      status: "sold",
      isActive: false,
      soldAt: FieldValue.serverTimestamp(),
      soldByInvoiceId: invoiceRef.id,
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
};

const getVerifiedPayosStatus = async (
  invoiceData: admin.firestore.DocumentData
) => {
  const orderCode = invoiceData?.payment?.orderCode;
  if (orderCode === undefined || orderCode === null || orderCode === "") {
    throw new HttpsError(
      "failed-precondition",
      "Invoice does not have a PayOS order code."
    );
  }

  const response = await fetch(`${PAYOS_ENDPOINT}/${orderCode}`, {
    method: "GET",
    headers: {
      "x-client-id": PAYOS_CLIENT_ID.value(),
      "x-api-key": PAYOS_API_KEY.value(),
    },
  });
  const json = (await response.json()) as {
    data?: {
      status?: string | number;
      paymentLinkId?: string;
      transactions?: Array<{ reference?: string; transactionId?: string }>;
    };
  };

  if (!response.ok) {
    console.error("PayOS status error:", json);
    throw new HttpsError("internal", "Failed to verify PayOS payment.");
  }

  const status = mapPayosStatus(json.data?.status);
  return {
    status,
    rawPayload: json,
    paymentLinkId: json.data?.paymentLinkId,
    transactionId:
      json.data?.transactions?.[0]?.transactionId ||
      json.data?.transactions?.[0]?.reference,
  };
};

const resolveAuctionStatus = (
  now: Date,
  startsAt: Date,
  endsAt: Date
): AuctionStatus => {
  if (now < startsAt) return "scheduled";
  if (now >= endsAt) return "ended";
  return "live";
};

const createWinnerInvoiceForAuction = async (
  auctionId: string
): Promise<WinnerInvoiceResult> => {
  const auctionRef = db.collection("auctions").doc(auctionId);
  const auctionSnap = await auctionRef.get();
  if (!auctionSnap.exists) {
    throw new HttpsError("not-found", "Auction not found.");
  }

  const auction = auctionSnap.data() || {};
  const artworkId = readOptionalString(auction.artworkId);
  const artistId = readOptionalString(auction.artistId);
  const topBidderId = readOptionalString(auction.topBidderId);
  const amount = Number(auction.currentBid ?? 0);
  const currency = readOptionalString(auction.currency) || "USD";

  if (!artworkId || !artistId || !topBidderId) {
    throw new HttpsError(
      "failed-precondition",
      "Auction does not have a winner."
    );
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new HttpsError(
      "failed-precondition",
      "Auction winning amount is invalid."
    );
  }

  const [artworkSnap, seller, buyer] = await Promise.all([
    db.collection("artworks").doc(artworkId).get(),
    getUserSnapshot(artistId),
    getUserSnapshot(topBidderId),
  ]);
  const artwork = artworkSnap.data() || {};
  const title = readOptionalString(artwork.title) || "Auction artwork";
  const image = resolveFirstArtworkImage(artwork.images);
  const invoiceRef = db.collection("invoices").doc();
  const invoiceNumber = buildInvoiceNumber(invoiceRef.id);
  const invoiceItem: Record<string, unknown> = {
    type: "artwork",
    title,
    quantity: 1,
    unitPrice: amount,
    artworkId,
  };
  if (image) {
    invoiceItem.image = image;
  }

  const txResult = await db.runTransaction(async (tx) => {
    const latestSnap = await tx.get(auctionRef);
    if (!latestSnap.exists) {
      throw new HttpsError("not-found", "Auction not found.");
    }
    const latest = latestSnap.data() || {};
    const existingInvoiceId = readOptionalString(latest.winnerInvoiceId);
    if (existingInvoiceId) {
      return {
        invoiceId: existingInvoiceId,
        created: false,
      };
    }

    tx.set(invoiceRef, {
      status: "sent",
      source: "auction",
      type: "auction",
      auctionId,
      artworkId,
      invoiceNumber,
      isActive: true,
      sellerId: artistId,
      buyerId: topBidderId,
      sellerSnapshot: {
        uid: artistId,
        displayName: seller.displayName || "Artist",
        photoURL: seller.photoURL || "",
      },
      buyer: {
        name: buyer.displayName || buyer.email || "Auction winner",
        email: buyer.email || "",
        message: "Auction winner invoice",
      },
      items: [invoiceItem],
      currency,
      totals: {
        subtotal: amount,
        total: amount,
      },
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      lastSentAt: FieldValue.serverTimestamp(),
      sentCount: 1,
    });

    tx.update(auctionRef, {
      status: "ended",
      winnerInvoiceId: invoiceRef.id,
      endedAt: latest.endedAt || FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    return {
      invoiceId: invoiceRef.id,
      created: true,
    };
  });

  if (txResult.created) {
    await createNotification(topBidderId, {
      type: "auction_won",
      actorId: artistId,
      actorName: seller.displayName || "Artium",
      auctionId,
      artworkId,
      message: "You won the auction. Please complete your invoice.",
    });
  }

  return {
    ...txResult,
    artworkId,
    artistId,
    topBidderId,
  };
};

const closeAuctionNow = async (
  auctionId: string
): Promise<{
  auctionId: string;
  status: AuctionStatus;
  invoiceId?: string;
  invoiceCreated?: boolean;
  hasWinner: boolean;
}> => {
  const auctionRef = db.collection("auctions").doc(auctionId);
  const closeResult = await db.runTransaction(async (tx) => {
    const auctionSnap = await tx.get(auctionRef);
    if (!auctionSnap.exists) {
      throw new HttpsError("not-found", "Auction not found.");
    }

    const auction = auctionSnap.data() || {};
    const currentStatus = auction.status as AuctionStatus;
    if (currentStatus === "settled") {
      return {
        status: currentStatus,
        hasWinner: !!auction.topBidderId && Number(auction.bidCount ?? 0) > 0,
      };
    }
    if (currentStatus === "cancelled") {
      throw new HttpsError(
        "failed-precondition",
        "Cancelled auctions cannot be closed for demo."
      );
    }

    const artworkId = readOptionalString(auction.artworkId);
    if (!artworkId) {
      throw new HttpsError(
        "failed-precondition",
        "Auction is missing artworkId."
      );
    }

    const hasWinner =
      !!readOptionalString(auction.topBidderId) &&
      Number(auction.bidCount ?? 0) > 0;

    tx.update(auctionRef, {
      status: "ended",
      endedAt: auction.endedAt || FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    if (!hasWinner) {
      tx.update(db.collection("artworks").doc(artworkId), {
        saleMode: "fixed",
        status: "for_sale",
        auctionId: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }

    return {
      status: "ended" as AuctionStatus,
      hasWinner,
    };
  });

  if (!closeResult.hasWinner) {
    return {
      auctionId,
      status: closeResult.status,
      hasWinner: false,
    };
  }

  const invoiceResult = await createWinnerInvoiceForAuction(auctionId);
  return {
    auctionId,
    status: "ended",
    invoiceId: invoiceResult.invoiceId,
    invoiceCreated: invoiceResult.created,
    hasWinner: true,
  };
};

export const createAuction = onCall(async (request) => {
  const uid = request.auth?.uid;
  if (!uid) {
    throw new HttpsError("unauthenticated", "Please sign in first.");
  }

  const artworkId = readRequiredString(request.data?.artworkId, "artworkId");
  const startsAt = readAuctionDate(request.data?.startsAt, "startsAt");
  const endsAt = readAuctionDate(request.data?.endsAt, "endsAt");
  const startingPrice = readPositiveNumber(
    request.data?.startingPrice,
    "startingPrice"
  );
  const minIncrement = readPositiveNumber(
    request.data?.minIncrement,
    "minIncrement"
  );
  const currency =
    typeof request.data?.currency === "string" &&
    AUCTION_CURRENCIES.includes(request.data.currency) ?
      request.data.currency :
      "USD";
  const stage = isAuctionStage(request.data?.stage) ?
    request.data.stage :
    "sketch";
  const now = new Date();

  if (startsAt >= endsAt) {
    throw new HttpsError(
      "invalid-argument",
      "startsAt must be before endsAt."
    );
  }

  if (endsAt <= now) {
    throw new HttpsError(
      "invalid-argument",
      "endsAt must be in the future."
    );
  }

  const artworkRef = db.collection("artworks").doc(artworkId);
  const auctionRef = db.collection("auctions").doc();
  const status = resolveAuctionStatus(now, startsAt, endsAt);

  await db.runTransaction(async (tx) => {
    const artworkSnap = await tx.get(artworkRef);
    if (!artworkSnap.exists) {
      throw new HttpsError("not-found", "Artwork not found.");
    }

    const artwork = artworkSnap.data() || {};
    const artistId = artwork.artistId || artwork.authorId;
    if (artistId !== uid) {
      throw new HttpsError(
        "permission-denied",
        "Only the artwork owner can create an auction."
      );
    }

    if (artwork.status === "sold" || artwork.isActive === false) {
      throw new HttpsError(
        "failed-precondition",
        "Sold artworks cannot be auctioned."
      );
    }

    if (artwork.saleMode === "auction" && artwork.auctionId) {
      throw new HttpsError(
        "failed-precondition",
        "This artwork already has an auction."
      );
    }

    // Tao auction va khoa artwork sang trang thai on_auction trong cung
    // transaction de tranh 1 artwork bi mo nhieu phien cung luc.
    tx.set(auctionRef, {
      artworkId,
      artistId: uid,
      status,
      stage,
      startsAt: Timestamp.fromDate(startsAt),
      endsAt: Timestamp.fromDate(endsAt),
      startingPrice,
      currentBid: startingPrice,
      minIncrement,
      topBidderId: null,
      bidCount: 0,
      currency,
      winnerInvoiceId: null,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    tx.update(artworkRef, {
      saleMode: "auction",
      auctionId: auctionRef.id,
      status: "on_auction",
      isActive: true,
      updatedAt: FieldValue.serverTimestamp(),
    });
  });

  return {
    auctionId: auctionRef.id,
    status,
  };
});

export const placeBid = onCall(async (request) => {
  const uid = request.auth?.uid;
  if (!uid) {
    throw new HttpsError("unauthenticated", "Please sign in first.");
  }

  const auctionId = readRequiredString(request.data?.auctionId, "auctionId");
  const amount = readPositiveNumber(request.data?.amount, "amount");
  const auctionRef = db.collection("auctions").doc(auctionId);
  const bidRef = auctionRef.collection("bids").doc();
  let result: PlaceBidTransactionResult | null = null;
  let previousTopBidderId: string | null = null;

  await db.runTransaction(async (tx) => {
    const auctionSnap = await tx.get(auctionRef);
    if (!auctionSnap.exists) {
      throw new HttpsError("not-found", "Auction not found.");
    }

    const auction = auctionSnap.data() || {};
    if (auction.artistId === uid) {
      throw new HttpsError(
        "failed-precondition",
        "Artists cannot bid on their own auction."
      );
    }

    if (["ended", "settled", "cancelled"].includes(auction.status)) {
      throw new HttpsError(
        "failed-precondition",
        "This auction is no longer accepting bids."
      );
    }

    const now = new Date();
    const startsAt = readAuctionDate(auction.startsAt, "startsAt");
    const endsAt = readAuctionDate(auction.endsAt, "endsAt");

    if (now < startsAt) {
      throw new HttpsError(
        "failed-precondition",
        "This auction has not started yet."
      );
    }

    if (now >= endsAt) {
      throw new HttpsError(
        "failed-precondition",
        "This auction has already ended."
      );
    }

    const currentBid = Number(auction.currentBid ?? auction.startingPrice ?? 0);
    const minIncrement = Number(auction.minIncrement ?? 0);
    const minimumBid = currentBid + minIncrement;

    if (amount < minimumBid) {
      throw new HttpsError(
        "invalid-argument",
        `Bid must be at least ${minimumBid}.`
      );
    }

    previousTopBidderId =
      typeof auction.topBidderId === "string" ? auction.topBidderId : null;
    const nextBidCount = Number(auction.bidCount ?? 0) + 1;

    // Ghi bid va cap nhat currentBid/topBidder trong 1 transaction.
    // Neu co 2 nguoi dat cung luc, Firestore se retry voi currentBid moi.
    tx.set(bidRef, {
      auctionId,
      bidderId: uid,
      amount,
      createdAt: FieldValue.serverTimestamp(),
    });

    tx.update(auctionRef, {
      status: "live",
      currentBid: amount,
      topBidderId: uid,
      bidCount: nextBidCount,
      lastBidAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    result = {
      auctionId,
      artworkId: typeof auction.artworkId === "string" ?
        auction.artworkId :
        undefined,
      currentBid: amount,
      topBidderId: uid,
      bidCount: nextBidCount,
    };
  });

  const bidResult = result as PlaceBidTransactionResult | null;
  if (!bidResult) {
    throw new HttpsError("internal", "Bid transaction did not finish.");
  }

  if (previousTopBidderId && previousTopBidderId !== uid) {
    const actorName = await getUserName(uid);
    await createNotification(previousTopBidderId, {
      type: "auction_outbid",
      actorId: uid,
      actorName,
      auctionId,
      artworkId: bidResult.artworkId,
      message: `${actorName} placed a higher bid on an auction.`,
    });
  }

  return bidResult;
});

export const createWinnerInvoice = onCall(async (request) => {
  const uid = request.auth?.uid;
  if (!uid) {
    throw new HttpsError("unauthenticated", "Please sign in first.");
  }

  const auctionId = readRequiredString(request.data?.auctionId, "auctionId");
  const auctionSnap = await db.collection("auctions").doc(auctionId).get();
  if (!auctionSnap.exists) {
    throw new HttpsError("not-found", "Auction not found.");
  }

  const auction = auctionSnap.data() || {};
  const artistId = readOptionalString(auction.artistId);
  const topBidderId = readOptionalString(auction.topBidderId);
  const status = readOptionalString(auction.status);
  const endsAt = readAuctionDate(auction.endsAt, "endsAt");
  if (status === "cancelled") {
    throw new HttpsError(
      "failed-precondition",
      "Cancelled auctions cannot create winner invoices."
    );
  }
  const canCreateAfterExpiry =
    ["scheduled", "live"].includes(status || "") &&
    Date.now() >= endsAt.getTime();
  if (!["ended", "settled"].includes(status || "") && !canCreateAfterExpiry) {
    throw new HttpsError(
      "failed-precondition",
      "Winner invoice can only be created after the auction ends."
    );
  }
  if (uid !== artistId && uid !== topBidderId) {
    throw new HttpsError(
      "permission-denied",
      "Only the artist or winner can create the winner invoice."
    );
  }

  return createWinnerInvoiceForAuction(auctionId);
});

export const demoCloseAuction = onCall(async (request) => {
  assertDemoMode();
  const uid = request.auth?.uid;
  if (!uid) {
    throw new HttpsError("unauthenticated", "Please sign in first.");
  }

  const auctionId = readRequiredString(request.data?.auctionId, "auctionId");
  const auctionSnap = await db.collection("auctions").doc(auctionId).get();
  if (!auctionSnap.exists) {
    throw new HttpsError("not-found", "Auction not found.");
  }
  const auction = auctionSnap.data() || {};
  if (auction.artistId !== uid) {
    throw new HttpsError(
      "permission-denied",
      "Only the artist can close this auction for demo."
    );
  }

  return closeAuctionNow(auctionId);
});

export const advanceAuctionStage = onCall(async (request) => {
  const uid = request.auth?.uid;
  if (!uid) {
    throw new HttpsError("unauthenticated", "Please sign in first.");
  }

  const auctionId = readRequiredString(request.data?.auctionId, "auctionId");
  const auctionRef = db.collection("auctions").doc(auctionId);

  return db.runTransaction(async (tx) => {
    const auctionSnap = await tx.get(auctionRef);
    if (!auctionSnap.exists) {
      throw new HttpsError("not-found", "Auction not found.");
    }

    const auction = auctionSnap.data() || {};
    if (auction.artistId !== uid) {
      throw new HttpsError(
        "permission-denied",
        "Only the artist can update auction stage."
      );
    }
    if (auction.status === "cancelled") {
      throw new HttpsError(
        "failed-precondition",
        "Cancelled auctions cannot change stage."
      );
    }

    const currentStage = isAuctionStage(auction.stage) ?
      auction.stage :
      "sketch";
    const currentIndex = AUCTION_STAGES.indexOf(currentStage);
    const nextStage = AUCTION_STAGES[currentIndex + 1];
    if (!nextStage) {
      throw new HttpsError(
        "failed-precondition",
        "Auction is already at final stage."
      );
    }

    tx.update(auctionRef, {
      stage: nextStage,
      updatedAt: FieldValue.serverTimestamp(),
    });

    return {
      auctionId,
      stage: nextStage,
    };
  });
});

// Scheduled function chot cac phien dau gia het gio.
// Chay moi 5 phut de kiem tra cac auction da het han.
export const closeExpiredAuctions = functions.pubsub
  .schedule("every 5 minutes")
  .onRun(async () => {
    const now = Timestamp.now();
    const snapshot = await db.collection("auctions")
      .where("status", "in", ["scheduled", "live"])
      .where("endsAt", "<=", now)
      .get();

    if (snapshot.empty) {
      console.log("No expired auctions to close.");
      return null;
    }

    let closedWithWinner = 0;
    let closedWithoutBids = 0;

    for (const docSnap of snapshot.docs) {
      const auction = docSnap.data();
      const auctionId = docSnap.id;
      const auctionRef = docSnap.ref;
      const artworkId = auction.artworkId;

      if (typeof artworkId !== "string" || !artworkId) {
        console.warn(`Auction ${auctionId} missing artworkId, skipping.`);
        continue;
      }

      try {
        const closeResult = await db.runTransaction(async (tx) => {
          const latestSnap = await tx.get(auctionRef);
          if (!latestSnap.exists) return null;
          const latest = latestSnap.data() || {};
          const currentStatus = latest.status as AuctionStatus;

          if (["ended", "settled", "cancelled"].includes(currentStatus)) {
            return null;
          }

          const topBidderId = typeof latest.topBidderId === "string" ?
            latest.topBidderId :
            null;
          const hasBids = Number(latest.bidCount ?? 0) > 0;
          const hasWinner = !!topBidderId && hasBids;
          const artistId = typeof latest.artistId === "string" ?
            latest.artistId :
            undefined;
          const artworkRef = db.collection("artworks").doc(artworkId);
          const artworkSnap = hasBids ? null : await tx.get(artworkRef);

          if (hasWinner) {
            tx.update(auctionRef, {
              status: "ended",
              endedAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            });

            return {
              hasWinner: true,
              shouldNotifyArtist: true,
              artistId,
              topBidderId,
              artworkId,
            } satisfies CloseAuctionResult;
          } else {
            tx.update(auctionRef, {
              status: "ended",
              endedAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            });

            if (artworkSnap?.exists) {
              tx.update(artworkRef, {
                saleMode: "fixed",
                status: "for_sale",
                auctionId: FieldValue.delete(),
                updatedAt: FieldValue.serverTimestamp(),
              });
            }

            if (hasBids) {
              console.warn(
                `Auction ${auctionId} has bids but no topBidderId.`
              );
            }

            return {
              hasWinner: false,
              shouldNotifyArtist: false,
            } satisfies CloseAuctionResult;
          }
        });

        if (!closeResult) continue;

        if (closeResult.hasWinner) {
          closedWithWinner++;
          const invoiceResult = await createWinnerInvoiceForAuction(auctionId);
          if (
            closeResult.shouldNotifyArtist &&
            closeResult.artistId &&
            closeResult.topBidderId
          ) {
            await createNotification(closeResult.artistId, {
              type: "auction_ended",
              actorId: closeResult.topBidderId,
              actorName: "Artium",
              auctionId,
              artworkId: closeResult.artworkId,
              message: invoiceResult.created ?
                "Your auction ended. Winner invoice is ready." :
                "Your auction ended. You have a winner!",
            });
          }
        } else {
          closedWithoutBids++;
        }
      } catch (err) {
        console.error(`Failed to close auction ${auctionId}:`, err);
      }
    }

    console.log(
      "closeExpiredAuctions done. " +
      `Closed: ${closedWithWinner} with winner, ` +
      `${closedWithoutBids} without bids.`
    );
    return null;
  });

// Scheduled function to recalc popularity scores every hour
export const calculatePopularityScores = functions.pubsub
  .schedule("every 1 hours")
  .onRun(async () => {
    const artworksRef = db.collection("artworks");
    const snapshot = await artworksRef.get();

    if (snapshot.empty) {
      console.log("No artworks found.");
      return null;
    }

    const batch = db.batch();

    snapshot.forEach((doc) => {
      const artwork = doc.data();
      const metrics = artwork.metrics || {likes: 0, views: 0};

      // Assumes you have a 'createdAt' Firestore Timestamp; fallback to now
      // to avoid NaN.
      const createdAt = artwork.createdAt?.toDate?.() || new Date();

      // --- Scoring Formula ---
      const points = (metrics.likes || 0) * 2 + (metrics.views || 0) * 0.5;
      const hoursSinceCreation =
        (Date.now() - createdAt.getTime()) / 3_600_000;
      const gravity = 1.8; // Gravity factor
      const score = points / Math.pow(hoursSinceCreation + 2, gravity);
      // -----------------------

      const artworkRefToUpdate = artworksRef.doc(doc.id);
      batch.update(artworkRefToUpdate, {popularityScore: score});
    });

    await batch.commit();
    console.log(`Updated popularity scores for ${snapshot.size} artworks.`);
    return null;
  });

// Notify post author when someone likes their post
export const onPostLike = functions.firestore
  .document("posts/{postId}/likes/{userId}")
  .onCreate(async (snap, context) => {
    const {postId, userId} = context.params;
    console.log("=== onPostLike triggered ===", {postId, userId});
    try {
      const postSnap = await db.collection("posts").doc(postId).get();
      if (!postSnap.exists) {
        console.log("Post not found:", postId);
        return null;
      }
      const postData = postSnap.data() || {};
      console.log("Post data:", JSON.stringify(postData, null, 2));
      const authorId =
        postData.authorId ||
        postData.authorSnapshot?.id ||
        postData.author?.id ||
        postData.userId;
      console.log("Extracted authorId:", authorId, "actorId (userId):", userId);
      if (!authorId) {
        console.log("No authorId found in post");
        return null;
      }
      if (authorId === userId) {
        console.log("Self-like detected, skipping notification");
        return null;
      }

      console.log("Creating notification for authorId:", authorId);
      const actorName = await getUserName(userId);
      console.log("Actor name:", actorName);
      await createNotification(authorId, {
        type: "like",
        actorId: userId,
        actorName,
        postId,
        message: `${actorName} liked your post`,
      });
      console.log("Notification created successfully");
    } catch (err) {
      console.error("onPostLike failed", err);
    }
    return null;
  });

// Notify artwork owner when someone likes their artwork
export const onArtworkLike = functions.firestore
  .document("artworks/{artworkId}/likes/{userId}")
  .onCreate(async (_snap, context) => {
    const {artworkId, userId} = context.params;
    try {
      const artworkSnap = await db.collection("artworks").doc(artworkId).get();
      if (!artworkSnap.exists) return null;
      const artwork = artworkSnap.data() || {};
      const authorId = artwork.authorId || artwork.artistId;
      if (!authorId || authorId === userId) return null;

      console.log("onArtworkLike create notification", {
        artworkId,
        actorId: userId,
        authorId,
      });
      const actorName = await getUserName(userId);
      const title = artwork.title ? ` "${artwork.title}"` : "";
      await createNotification(authorId, {
        type: "like",
        actorId: userId,
        actorName,
        postId: artworkId,
        message: `${actorName} liked your artwork${title}`,
      });
    } catch (err) {
      console.error("onArtworkLike failed", err);
    }
    return null;
  });

// Notify post author when someone comments
export const onPostComment = functions.firestore
  .document("posts/{postId}/comments/{commentId}")
  .onCreate(async (snap, context) => {
    const {postId} = context.params;
    const data = snap.data() || {};
    const actorId = data.author?.id || data.author?.uid || data.authorId;
    if (!actorId) return null;

    try {
      const postSnap = await db.collection("posts").doc(postId).get();
      if (!postSnap.exists) return null;
      const postData = postSnap.data() || {};
      const authorId = postData.authorId;
      if (!authorId || authorId === actorId) return null;

      const actorName = data.author?.name || (await getUserName(actorId));
      await createNotification(authorId, {
        type: "comment",
        actorId,
        actorName,
        postId,
        message: `${actorName} commented on your post`,
      });
    } catch (err) {
      console.error("onPostComment failed", err);
    }
    return null;
  });

// Notify original author when someone reshares
export const onPostReshare = functions.firestore
  .document("posts/{postId}")
  .onCreate(async (snap) => {
    const data = snap.data() || {};
    if (!data.isReshare) return null;
    const targetAuthorId = data.resharedFrom?.id || data.resharedFrom?.authorId;
    const actorId = data.authorId;
    if (!targetAuthorId || !actorId || targetAuthorId === actorId) return null;

    try {
      const actorName =
        data.authorSnapshot?.name || (await getUserName(actorId));
      await createNotification(targetAuthorId, {
        type: "reshare",
        actorId,
        actorName,
        postId: snap.id,
        message: `${actorName} reshared your post`,
      });
    } catch (err) {
      console.error("onPostReshare failed", err);
    }
    return null;
  });

const assertInvoiceParty = (
  uid: string | undefined,
  invoice: admin.firestore.DocumentData
) => {
  if (!uid) {
    throw new HttpsError("unauthenticated", "Please sign in first.");
  }
  if (invoice.sellerId !== uid && invoice.buyerId !== uid) {
    throw new HttpsError(
      "permission-denied",
      "Only the invoice buyer or seller can pay this invoice."
    );
  }
};

// Works out what to charge from server-side data. Invoice totals are written
// by the app, so they are only trusted when the seller set them.
const resolvePayableVnd = async (
  invoice: admin.firestore.DocumentData
): Promise<number> => {
  const usdRate =
    Number(process.env.USD_TO_VND_RATE) || DEFAULT_USD_TO_VND_RATE;
  const auctionId = getInvoiceAuctionId(invoice);
  if (auctionId) {
    const auction =
      (await db.collection("auctions").doc(auctionId).get()).data();
    if (!auction || auction.topBidderId !== invoice.buyerId) {
      throw new HttpsError(
        "failed-precondition",
        "This invoice does not match the auction result."
      );
    }
    const bid = parseArtworkPrice({
      amount: auction.currentBid,
      currency: auction.currency,
    });
    if (!bid) {
      throw new HttpsError("failed-precondition", "Invalid winning bid.");
    }
    return toVnd(bid, usdRate);
  }

  const items: Array<{artworkId?: unknown; quantity?: unknown}> =
    Array.isArray(invoice.items) ? invoice.items : [];
  const prices = new Map<string, Money | null>();
  for (const artworkId of collectInvoiceArtworkIds(invoice)) {
    const artwork =
      (await db.collection("artworks").doc(artworkId).get()).data();
    if (!artwork || artwork.artistId !== invoice.sellerId) {
      throw new HttpsError(
        "failed-precondition",
        "The seller does not own an artwork on this invoice."
      );
    }
    if (artwork.status === "sold" || artwork.saleMode === "auction") {
      throw new HttpsError(
        "failed-precondition",
        "An artwork on this invoice is no longer for sale."
      );
    }
    prices.set(artworkId, parseArtworkPrice(artwork.price));
  }

  // Sellers never set buyerId, so these totals are the seller's own price.
  if (!invoice.buyerId) {
    const total = parseArtworkPrice({
      amount: invoice.totals?.total,
      currency: invoice.currency,
    });
    if (!total) {
      throw new HttpsError("invalid-argument", "Invalid invoice total.");
    }
    return toVnd(total, usdRate);
  }

  let sum = 0;
  for (const item of items) {
    const price = prices.get(String(item.artworkId ?? ""));
    const quantity = Number(item.quantity ?? 1);
    if (!price || !Number.isInteger(quantity) || quantity < 1) {
      throw new HttpsError(
        "failed-precondition",
        "This invoice has an item without a fixed price."
      );
    }
    sum += toVnd(price, usdRate) * quantity;
  }
  if (sum <= 0) {
    throw new HttpsError("invalid-argument", "Invalid invoice total.");
  }
  return Math.round(applyPromo(sum, invoice.promoCode));
};

export const createPayosPaymentLink = onCall(
  {
    secrets: [PAYOS_CLIENT_ID, PAYOS_API_KEY, PAYOS_CHECKSUM_KEY],
  },
  async (request) => {
    const invoiceId = request.data?.invoiceId as string | undefined;
    if (!invoiceId) {
      throw new HttpsError("invalid-argument", "invoiceId is required.");
    }

    const invoiceRef = db.collection("invoices").doc(invoiceId);
    const invoiceSnap = await invoiceRef.get();
    if (!invoiceSnap.exists) {
      throw new HttpsError("not-found", "Invoice not found.");
    }

    const invoice = invoiceSnap.data() as admin.firestore.DocumentData;
    assertInvoiceParty(request.auth?.uid, invoice);

    if (invoice.payment?.status === "paid") {
      throw new HttpsError("failed-precondition", "Invoice already paid.");
    }

    const amount = await resolvePayableVnd(invoice);

    const description = `Invoice ${invoice.invoiceNumber || invoiceId}`;
    const projectId = resolveProjectId();
    if (!projectId) {
      throw new HttpsError("internal", "Missing Firebase project id.");
    }
    const hostingBase =
      process.env.PAYOS_HOSTING_BASE_URL || `https://${projectId}.web.app`;
    const normalizedBase = hostingBase.replace(/\/+$/, "");
    const requestReturnBase = request.data?.returnUrlBase as string | undefined;
    const requestCancelBase = request.data?.cancelUrlBase as string | undefined;
    const baseReturnUrl = requestReturnBase || `${normalizedBase}/payos/return`;
    const baseCancelUrl = requestCancelBase || `${normalizedBase}/payos/cancel`;

    if (invoice.payment?.checkoutUrl && invoice.payment?.orderCode) {
      const existingReturnUrl = buildRedirectUrl(baseReturnUrl, {
        invoiceId,
        orderCode: invoice.payment.orderCode,
      });
      const existingCancelUrl = buildRedirectUrl(baseCancelUrl, {
        invoiceId,
        orderCode: invoice.payment.orderCode,
      });
      const canReuse =
        invoice.payment.status !== "paid" &&
        invoice.payment.returnUrl === existingReturnUrl &&
        invoice.payment.cancelUrl === existingCancelUrl &&
        invoice.payment.amount === amount &&
        invoice.payment.version === PAYOS_LINK_VERSION;

      if (canReuse) {
        return {
          checkoutUrl: invoice.payment.checkoutUrl,
          orderCode: invoice.payment.orderCode,
          paymentLinkId: invoice.payment.paymentLinkId,
          returnUrl: invoice.payment.returnUrl,
          cancelUrl: invoice.payment.cancelUrl,
        };
      }
    }

    const orderCode = buildOrderCode();
    const returnUrl = buildRedirectUrl(baseReturnUrl, {
      invoiceId,
      orderCode,
    });
    const cancelUrl = buildRedirectUrl(baseCancelUrl, {
      invoiceId,
      orderCode,
    });

    const payload = {
      orderCode,
      amount,
      description,
      returnUrl,
      cancelUrl,
      signature: buildPayosSignature({
        amount,
        cancelUrl,
        description,
        orderCode,
        returnUrl,
      }),
    };

    const response = await fetch(PAYOS_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-client-id": PAYOS_CLIENT_ID.value(),
        "x-api-key": PAYOS_API_KEY.value(),
      },
      body: JSON.stringify(payload),
    });

    const json = (await response.json()) as {
      data?: {
        checkoutUrl?: string;
        orderCode?: number;
        paymentLinkId?: string;
      };
    };
    if (!response.ok || !json.data?.checkoutUrl) {
      console.error("PayOS error:", json);
      throw new HttpsError("internal", "Failed to create payment link.");
    }

    const paymentData = json.data;

    await invoiceRef.update({
      payment: {
        provider: "payos",
        status: "pending",
        orderCode: paymentData.orderCode ?? orderCode,
        amount,
        currency: "VND",
        paymentLinkId: paymentData.paymentLinkId,
        checkoutUrl: paymentData.checkoutUrl,
        returnUrl,
        cancelUrl,
        version: PAYOS_LINK_VERSION,
        createdAt: FieldValue.serverTimestamp(),
      },
    });

    return {
      checkoutUrl: paymentData.checkoutUrl,
      orderCode: paymentData.orderCode ?? orderCode,
      paymentLinkId: paymentData.paymentLinkId,
      returnUrl,
      cancelUrl,
    };
  }
);

export const finalizePayosPayment = onCall(
  {
    secrets: [PAYOS_CLIENT_ID, PAYOS_API_KEY],
  },
  async (request) => {
    const invoiceId = request.data?.invoiceId as string | undefined;
    if (!invoiceId) {
      throw new HttpsError("invalid-argument", "invoiceId is required.");
    }

    const invoiceRef = db.collection("invoices").doc(invoiceId);
    const invoiceSnap = await invoiceRef.get();
    if (!invoiceSnap.exists) {
      throw new HttpsError("not-found", "Invoice not found.");
    }

    const invoiceData = invoiceSnap.data() as admin.firestore.DocumentData;
    assertInvoiceParty(request.auth?.uid, invoiceData);
    const isAlreadyPaid =
      invoiceData?.payment?.status === "paid" || invoiceData?.status === "paid";
    if (isAlreadyPaid) {
      return {status: "paid"};
    }

    const verified = await getVerifiedPayosStatus(invoiceData);
    const update: Record<string, unknown> = {
      "payment.status": verified.status ?? "pending",
      "payment.rawPayload": verified.rawPayload,
    };
    if (verified.paymentLinkId) {
      update["payment.paymentLinkId"] = verified.paymentLinkId;
    }
    if (verified.transactionId) {
      update["payment.transactionId"] = verified.transactionId;
    }

    const batch = db.batch();
    if (verified.status === "paid") {
      addPaidInvoiceSettlement(batch, invoiceRef, invoiceData, update);
    } else {
      batch.update(invoiceRef, update);
    }
    await batch.commit();
    return {status: verified.status ?? "pending"};
  }
);

export const demoMarkAuctionInvoicePaid = onCall(async (request) => {
  assertDemoMode();
  const uid = request.auth?.uid;
  if (!uid) {
    throw new HttpsError("unauthenticated", "Please sign in first.");
  }

  const invoiceId = readRequiredString(request.data?.invoiceId, "invoiceId");
  const invoiceRef = db.collection("invoices").doc(invoiceId);
  const invoiceSnap = await invoiceRef.get();
  if (!invoiceSnap.exists) {
    throw new HttpsError("not-found", "Invoice not found.");
  }

  const invoiceData = invoiceSnap.data() as admin.firestore.DocumentData;
  const auctionId = getInvoiceAuctionId(invoiceData);
  if (!auctionId) {
    throw new HttpsError(
      "failed-precondition",
      "Demo payment is only available for auction invoices."
    );
  }
  if (invoiceData.buyerId !== uid && invoiceData.sellerId !== uid) {
    throw new HttpsError(
      "permission-denied",
      "Only the invoice buyer or seller can mark this demo invoice paid."
    );
  }

  const isAlreadyPaid =
    invoiceData?.payment?.status === "paid" || invoiceData?.status === "paid";
  if (isAlreadyPaid) {
    return {status: "paid", invoiceId};
  }

  const batch = db.batch();
  addPaidInvoiceSettlement(batch, invoiceRef, invoiceData, {
    "payment.provider": invoiceData.payment?.provider || "payos",
    "payment.rawPayload": {
      source: "demoMarkAuctionInvoicePaid",
      markedBy: uid,
    },
  });
  await batch.commit();
  return {status: "paid", invoiceId};
});

export const payosWebhook = onRequest(
  {
    secrets: [PAYOS_CHECKSUM_KEY],
  },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).send("Method Not Allowed");
      return;
    }

    if (!isValidWebhook(req.body, PAYOS_CHECKSUM_KEY.value())) {
      res.status(401).send("Invalid signature");
      return;
    }

    const payload = req.body;
    const data = payload.data;
    if (data.code !== "00") {
      res.status(200).send("ignored");
      return;
    }

    const snapshot = await db.collection("invoices")
      .where("payment.orderCode", "==", Number(data.orderCode))
      .limit(1)
      .get();
    if (snapshot.empty) {
      // PayOS sends a sample order when the webhook URL is registered.
      res.status(200).send("unknown order");
      return;
    }

    const invoiceDoc = snapshot.docs[0];
    const invoiceData = invoiceDoc.data();
    if (invoiceData.payment?.status === "paid") {
      res.status(200).send("ok");
      return;
    }
    if (Number(data.amount) < Number(invoiceData.payment?.amount)) {
      console.warn("PayOS amount is lower than the invoice", invoiceDoc.id);
      res.status(200).send("amount mismatch");
      return;
    }

    const update: Record<string, unknown> = {"payment.rawPayload": payload};
    if (data.paymentLinkId) {
      update["payment.paymentLinkId"] = data.paymentLinkId;
    }
    if (data.reference) {
      update["payment.transactionId"] = data.reference;
    }
    const batch = db.batch();
    addPaidInvoiceSettlement(batch, invoiceDoc.ref, invoiceData, update);
    await batch.commit();
    res.status(200).send("ok");
  }
);

export const onEventInvite = functions.firestore
  .document("users/{userId}/event_rsvps/{eventId}")
  .onWrite(async (change, context) => {
    const {userId, eventId} = context.params;
    const after = change.after.data();
    if (after?.status !== "invited") return null;
    if (change.before.data()?.status === "invited") return null;

    const event = (await db.collection("events").doc(eventId).get()).data();
    if (!event || event.organizerId === userId) return null;

    const actorName = await getUserName(event.organizerId);
    const note = readOptionalString(after.inviteNote);
    await createNotification(userId, {
      type: "event_invite",
      actorId: event.organizerId,
      actorName,
      eventId,
      message: `${actorName} invited you to ${event.title || "an event"}.` +
        (note ? ` "${note.slice(0, 200)}"` : ""),
    });
    return null;
  });
