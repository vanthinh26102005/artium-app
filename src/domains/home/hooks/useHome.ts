import { useCallback, useEffect, useMemo, useState } from "react";
import { Image } from "expo-image";
import { HOME_CONSTANTS } from "../constants";
import { getLatestBlogs, getOldestEditorialsAsNews } from "../services/blogService";
import { getEvents } from "../../discover/services/eventService"; // Re-use from discover
import { getTrendingArtworks } from "../../artwork/services/artworkService"; // Re-use from artwork
import { getPopularArtists } from "../services/artistService"; // New service
import type { HomeBlogItem, HomeNewsItem, HomeEventItem, HomeFollowingProfile } from "../types";
import type { Artwork } from "../../discover/types";

const prefetchImages = (urls: Array<string | undefined | null>) => {
  const uniqueUrls = Array.from(
    new Set(
      urls.filter(
        (url): url is string => typeof url === "string" && url.trim().length > 0
      )
    )
  );
  if (uniqueUrls.length) {
    void Image.prefetch(uniqueUrls.slice(0, 18));
  }
};

/**
 * Hook for home screen data.
 * Fetches real data for all sections from Firestore.
 */
export function useHome() {
  const [blogs, setBlogs] = useState<HomeBlogItem[]>([]);
  const [news, setNews] = useState<HomeNewsItem[]>([]);
  const [events, setEvents] = useState<HomeEventItem[]>([]);
  const [sellItems, setSellItems] = useState<Artwork[]>([]);
  const [following, setFollowing] = useState<HomeFollowingProfile[]>([]);
  
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const fetchData = useCallback(
    async (asRefresh: boolean) => {
      try {
        if (asRefresh) {
          setIsRefreshing(true);
        } else {
          setIsLoading(true);
        }
        setError(null);

        const loadBlogs = getLatestBlogs(5).then((fetchedBlogs) => {
          setBlogs(fetchedBlogs);
          prefetchImages(
            fetchedBlogs.flatMap((item) => [item.image, item.authorAvatar])
          );
          return fetchedBlogs;
        });

        const loadNews = getOldestEditorialsAsNews(5).then((fetchedNews) => {
          setNews(fetchedNews);
          prefetchImages(fetchedNews.map((item) => item.image));
          return fetchedNews;
        });

        const loadEvents = getEvents(5, null, {
          includeAttendeeCounts: false,
        }).then((res) => {
          const fetchedEvents = res.events.map((event) => ({
            ...event,
            dateLabel: event.timeLabel ?? "",
            dateISO: event.datetime ?? event.startDate,
            label: event.eventType,
          }));
          setEvents(fetchedEvents);
          prefetchImages(fetchedEvents.map((item) => item.image));
          return fetchedEvents;
        });

        const loadTrending = getTrendingArtworks(10).then((fetchedTrending) => {
          setSellItems(fetchedTrending);
          prefetchImages(
            fetchedTrending.flatMap((item) => [item.image, item.artistAvatar])
          );
          return fetchedTrending;
        });

        const loadArtists = getPopularArtists(15).then((fetchedArtists) => {
          setFollowing(fetchedArtists);
          prefetchImages(fetchedArtists.map((item) => item.avatar));
          return fetchedArtists;
        });

        const results = await Promise.allSettled([
          loadBlogs,
          loadNews,
          loadEvents,
          loadTrending,
          loadArtists,
        ]);

        const failed = results.find((result) => result.status === "rejected");
        if (failed && failed.status === "rejected") {
          throw failed.reason;
        }
      } catch (err: any) {
        setError(err);
      } finally {
        if (asRefresh) {
          setIsRefreshing(false);
        } else {
          setIsLoading(false);
        }
      }
    },
    []
  );

  useEffect(() => {
    fetchData(false);
  }, [fetchData]);

  const sellItemsPreview = useMemo(
    () => sellItems.slice(0, HOME_CONSTANTS.SELL_ITEMS_PREVIEW_COUNT),
    [sellItems]
  );
  
  const popularArtists = useMemo(() => following, [following]);

  return {
    news,
    blogs,
    events,
    sellItems,
    following,
    popularArtists,
    sellItemsPreview,
    isLoading,
    isRefreshing,
    refreshHome: () => fetchData(true),
    error,
  };
}
