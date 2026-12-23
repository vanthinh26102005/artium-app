import { useEffect, useMemo, useRef, useState } from "react";
import { Alert } from "react-native";
import { useNavigation } from "@react-navigation/native";
import { collection, doc, getDocs, onSnapshot, orderBy, query, where, writeBatch } from "firebase/firestore";
import { firestore } from "@/configs/firebase";
import { useAuth } from "@/domains/auth/contexts/AuthContext";
import { SidebarKey } from "../../../shared/hooks/useSidebar";
import {
  Artist,
  Artwork,
  Folder,
  InventoryStatus,
  ViewMode,
} from "../types";
import { deleteArtwork } from "@/domains/artwork/services/artworkService";

const LISTING_STATUS: Record<InventoryStatus, string> = {
  Available: "for_sale",
  "On Hold": "inquire",
  Sold: "sold",
};

const BATCH_LIMIT = 500;

export function useInventoryList() {
  const navigation = useNavigation<any>();
  const { currentUser } = useAuth();
  const [activeKey, setActiveKey] = useState<SidebarKey>("inventory");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [tab, setTab] = useState<"artworks" | "artists">("artworks");
  
  // Data State
  const [artworks, setArtworks] = useState<Artwork[]>([]);
  const [newFolders, setNewFolders] = useState<Folder[]>([]);
  const [loading, setLoading] = useState(true);
  
  // UI State
  const [viewMode, setViewMode] = useState<ViewMode>("grid");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [queryText, setQueryText] = useState("");
  const [flashMessage, setFlashMessage] = useState<string | null>(null);
  
  // Folder Picker State
  const [activeFolder, setActiveFolder] = useState<string | null>(null);
  const [newFolderName, setNewFolderName] = useState("");
  const [showFolderPicker, setShowFolderPicker] = useState(false);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const nextFolderIndex = useRef(1);
  const DEFAULT_UPLOAD_FOLDER = "Unsorted";

  const mapArtworkDoc = (doc: any): Artwork => {
    const data = doc.data();

    // Map Firestore data to Inventory Artwork type
    // Assuming data structure matches what's saved in uploadService
    const dim = data.dimension || {};
    const dimensionStr = `${dim.h || 0} × ${dim.w || 0} × ${dim.d || 0} ${dim.unit || "in"}`;

    const normalizedStatus =
      typeof data.status === "string" ? data.status.toLowerCase() : undefined;
    let status: InventoryStatus = "Available";
    if (normalizedStatus === "sold" || data.isActive === false) status = "Sold";
    if (normalizedStatus === "inquire") status = "On Hold";

    const rawPrice = data.price;
    const priceLabel = rawPrice
      ? typeof rawPrice === "number"
        ? `$${rawPrice}`
        : rawPrice.includes("$")
          ? rawPrice
          : `$${rawPrice}`
      : "Price on Request";

    return {
      id: doc.id,
      title: data.title || "Untitled",
      artist: data.artist?.name || data.authorName || "Unknown Artist",
      year: parseInt(data.year) || new Date().getFullYear(),
      price: priceLabel,
      status: status,
      isActive: data.isActive,
      folder: data.folder || "Unsorted",
      thumbnail: data.images?.[0] || "",
      dimensions: dimensionStr,
      images: data.images || [],
      tags: data.tags || [],
      details: {
        title: data.title,
        description: data.description,
        year: data.year,
        edition: data.edition,
        materials: data.medium || data.materials,
        price: data.price,
        quantity: "1",
        dimensions: {
          unit: dim.unit || "in",
          height: dim.h,
          width: dim.w,
          depth: dim.d,
        },
        weight: {
          unit: "lbs",
          value: data.weight || "0",
        },
        status: data.status,
        hasFrame: false,
      },
    };
  };

  // --- Real-time Data Fetching ---
  useEffect(() => {
    if (!currentUser) {
      setArtworks([]);
      setLoading(false);
      return;
    }

    setLoading(true);
    const q = query(
      collection(firestore, "artworks"),
      where("authorId", "==", currentUser.uid),
      orderBy("createdAt", "desc")
    );

    const unsubscribe = onSnapshot(q, (snapshot) => {
      const fetchedArtworks: Artwork[] = snapshot.docs.map(mapArtworkDoc);
      
      setArtworks(fetchedArtworks);
      setLoading(false);
    }, (error) => {
      console.error("Error fetching inventory:", error);
      setLoading(false);
    });

    return () => unsubscribe();
  }, [currentUser]);

  const refreshInventory = async () => {
    if (!currentUser) return;
    try {
      const q = query(
        collection(firestore, "artworks"),
        where("authorId", "==", currentUser.uid),
        orderBy("createdAt", "desc")
      );
      const snapshot = await getDocs(q);
      const fetchedArtworks: Artwork[] = snapshot.docs.map(mapArtworkDoc);
      setArtworks(fetchedArtworks);
    } catch (error) {
      console.error("Error refreshing inventory:", error);
    }
  };

  // Folders live on the artworks; a new one is saved once an artwork moves into it.
  const folders = useMemo<Folder[]>(() => {
    const saved = [...new Set(artworks.map((item) => item.folder))];
    return [
      ...saved.map((name) => ({
        id: name,
        name,
        count: artworks.filter((item) => item.folder === name).length,
        tone: "#F8FAFC",
      })),
      ...newFolders.filter((folder) => !saved.includes(folder.name)),
    ];
  }, [artworks, newFolders]);

  const artists = useMemo<Artist[]>(
    () =>
      [...new Set(artworks.map((item) => item.artist))].map((name) => {
        const works = artworks.filter((item) => item.artist === name);
        return {
          id: name,
          name,
          origin: "",
          artworks: works.length,
          represented: true,
          avatar: works[0].thumbnail,
        };
      }),
    [artworks]
  );

  const selectedCount = selectedIds.length;
  const hasSelection = selectedCount > 0;

  // --- Filtering Logic ---
  const filteredArtworks = useMemo(() => {
    const term = queryText.trim().toLowerCase();
    const byFolder = activeFolder
      ? artworks.filter((item) => item.folder === activeFolder)
      : artworks;
    if (!term) return byFolder;
    return byFolder.filter(
      (item) =>
        item.title.toLowerCase().includes(term) ||
        item.artist.toLowerCase().includes(term)
    );
  }, [artworks, queryText, activeFolder]);

  const filteredArtists = useMemo(() => {
    const term = queryText.trim().toLowerCase();
    if (!term) return artists;
    return artists.filter(
      (item) =>
        item.name.toLowerCase().includes(term) ||
        item.origin.toLowerCase().includes(term)
    );
  }, [artists, queryText]);

  // --- Effects ---
  useEffect(() => {
    if (!flashMessage) return;
    const t = setTimeout(() => setFlashMessage(null), 2600);
    return () => clearTimeout(t);
  }, [flashMessage]);

  // --- Actions ---
  const toggleSelect = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const openDetail = (artwork: Artwork) => {
    // Navigate to ArtworkDetail with the ID. 
    // The screen will fetch fresh data, or you can pass 'artwork' param if you want instant load (but partial data if mapped differently).
    navigation.navigate("ArtworkDetail" as never, { id: artwork.id } as never);
  };

  const clearSelection = () => setSelectedIds([]);

  // The Firestore listener refreshes the list after each write.
  const updateArtworks = async (
    ids: string[],
    patch: Record<string, unknown>,
    successMessage: string
  ) => {
    try {
      for (let i = 0; i < ids.length; i += BATCH_LIMIT) {
        const batch = writeBatch(firestore);
        ids
          .slice(i, i + BATCH_LIMIT)
          .forEach((id) => batch.update(doc(firestore, "artworks", id), patch));
        await batch.commit();
      }
      setFlashMessage(successMessage);
      clearSelection();
    } catch (error) {
      console.error("Error updating artworks:", error);
      Alert.alert("Update failed", "Artworks in an auction cannot change status.");
    }
  };

  const bulkUpdateStatus = (status: InventoryStatus) =>
    updateArtworks(
      selectedIds,
      { status: LISTING_STATUS[status], isActive: status !== "Sold" },
      `Updated ${selectedCount} item(s) to ${status}`
    );

  const bulkMoveToFolder = (folder: string) =>
    updateArtworks(selectedIds, { folder }, `Moved ${selectedCount} item(s) to ${folder}`);

  const moveSingleToFolder = (id: string, folder: string) =>
    updateArtworks([id], { folder }, `Moved to ${folder}`);

  const removeSelected = async () => {
    if (!currentUser) return;
    const results = await Promise.allSettled(
      selectedIds.map((id) => deleteArtwork(id, currentUser.uid))
    );
    const failed = results.filter((result) => result.status === "rejected").length;
    setFlashMessage(`Removed ${results.length - failed} item(s)`);
    clearSelection();
    if (failed) {
      Alert.alert("Some items were not removed", "Artworks in an auction cannot be deleted.");
    }
  };

  const bulkRemove = () =>
    Alert.alert(`Delete ${selectedCount} artwork(s)?`, "This cannot be undone.", [
      { text: "Cancel", style: "cancel" },
      { text: "Delete", style: "destructive", onPress: () => void removeSelected() },
    ]);

  // --- Folder Management ---
  const handleConfirmCreateFolder = () => {
    const name = newFolderName.trim();
    if (!name) return null;
    
    const suffix = nextFolderIndex.current++;
    const palette = ["#E0F2FE", "#F7FEE7", "#FFECE5", "#F3E8FF"];
    const tone = palette[folders.length % palette.length];
    const newFolder: Folder = {
      id: `fd-${Date.now()}-${suffix}`,
      name,
      count: 0,
      tone,
    };
    
    setNewFolders((prev) => [...prev, newFolder]);
    setFlashMessage(`Created "${name}"`);
    setActiveFolder(name);
    setNewFolderName("");
    setCreatingFolder(false);
    return name;
  };

  const getFolderCount = (folderName: string) =>
    artworks.filter((item) => item.folder === folderName).length;

  return {
    navigation,
    activeKey,
    setActiveKey,
    sidebarOpen,
    setSidebarOpen,
    tab,
    setTab,
    viewMode,
    setViewMode,
    query: queryText,
    setQuery: setQueryText,
    flashMessage,
    
    // Data
    artworks: filteredArtworks,
    artists: filteredArtists,
    folders,
    loading,
    
    // Selection
    selectedIds,
    hasSelection,
    selectedCount,
    toggleSelect,
    clearSelection,
    
    // Bulk Actions
    bulkUpdateStatus,
    bulkMoveToFolder,
    moveSingleToFolder,
    bulkRemove,
    openDetail,
    setFlashMessage,

    // Folder Picker
    showFolderPicker,
    setShowFolderPicker,
    activeFolder,
    setActiveFolder,
    creatingFolder,
    setCreatingFolder,
    newFolderName,
    setNewFolderName,
    handleConfirmCreateFolder,
    getFolderCount,
    refreshInventory,
  };
}
