import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useServerFn } from "@tanstack/react-start";
import { useLocation } from "@tanstack/react-router";
import { getPublishedCalls, getCallContent } from "./calls.functions";
import {
  adminListCalls,
  adminSaveCall,
  adminPublishCall,
  adminRelistCall,
  adminCloseCall,
  adminArchiveCall,
  adminDuplicateCall,
  adminDeleteCall,
} from "./admin.functions";
import type { FullCall, PublicCall, StockCall } from "./types";
import { normalizeSeries } from "./series";

interface CallsContextValue {
  calls: StockCall[];
  getCall: (id: string) => StockCall | undefined;
  refreshAdmin: () => Promise<void>;
  createCall: (call: StockCall) => Promise<void>;
  updateCall: (id: string, patch: Partial<StockCall>) => Promise<void>;
  closeCall: (id: string, exitPrice: number) => Promise<void>;
  archiveCall: (id: string) => Promise<void>;
  publishCall: (id: string) => Promise<void>;
  duplicateCall: (id: string) => Promise<{ id: string; callNumber: number }>;
  relistCall: (id: string) => Promise<void>;
  deleteCall: (id: string) => Promise<void>;
  unlock: (id: string, accessToken?: string) => Promise<FullCall | PublicCall | null>;
  /** Reloads a sheet this browser already paid for. Resolves false when it has no purchase. */
  restore: (id: string) => Promise<boolean>;
  /** Calls whose paid sheet is actually loaded, not merely remembered as bought. */
  unlocked: string[];
  /** False until the first list of calls has arrived. */
  loaded: boolean;
}

const CallsContext = createContext<CallsContextValue | null>(null);
const UNLOCK_KEY = "ml.unlocked.v2";

function rememberedUnlocks(): string[] {
  try {
    const ids: unknown = JSON.parse(window.localStorage.getItem(UNLOCK_KEY) ?? "[]");
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function toStockCall(c: PublicCall): StockCall {
  return {
    id: c.id,
    callNumber: c.callNumber,
    chartImage: c.chartImage,
    stock: c.stock ?? "",
    ticker: c.ticker ?? "",
    exchange: c.exchange ?? "",
    sector: c.sector,
    direction: c.direction,
    status: c.state === "draft" ? "live" : c.state,
    access: c.locked ? "paid" : "free",
    price: c.price,
    currentPrice: c.currentPrice ?? 0,
    entry: c.entry ?? 0,
    target: c.target ?? 0,
    stopLoss: c.stopLoss ?? 0,
    term: c.term as StockCall["term"],
    coverage: c.coverage,
    segment: c.segment,
    timeframe: c.timeframe,
    changePct: c.changePct ?? 0,
    view: c.view ?? "",
    publishedAt: c.publishedAt ?? new Date().toISOString().slice(0, 10),
    closedAt: c.closedAt ?? undefined,
    exitPrice: c.exitPrice,
    summary: c.summary ?? "",
    research: c.research ?? [],
    catalysts: c.catalysts ?? [],
    series: normalizeSeries(c.series),
    confidence: c.confidence,
    potentialPctDisplay: c.potentialPct,
    riskPctDisplay: c.riskPct,
    potentialPctOverride: c.potentialPctOverride,
    realisedPnlPctOverride: c.realisedPnlPctOverride,
    checkoutHeadline: c.checkoutHeadline,
    checkoutSubtext: c.checkoutSubtext,
  };
}

function toAdminStockCall(c: FullCall): StockCall {
  return {
    ...toStockCall(c),
    status: c.state,
    access: c.price > 0 ? "paid" : "free",
    checkoutHeadline: c.checkoutHeadline,
    checkoutSubtext: c.checkoutSubtext,
  };
}

function toInput(c: StockCall) {
  return {
    callNumber: c.callNumber,
    publishedAt: c.publishedAt,
    state: c.status,
    price: c.access === "free" ? 0 : c.price,
    stock: c.stock,
    ticker: c.ticker,
    exchange: c.exchange,
    sector: c.sector,
    direction: c.direction,
    entry: c.entry,
    target: c.target,
    stopLoss: c.stopLoss,
    exitPrice: c.exitPrice,
    currentPrice: c.currentPrice,
    term: c.term,
    coverage: c.coverage,
    segment: c.segment,
    timeframe: c.timeframe,
    changePct: c.changePct,
    confidence: c.confidence,
    summary: c.summary,
    view: c.view,
    research: c.research,
    catalysts: c.catalysts,
    series: normalizeSeries(c.series),
    chartImage: c.chartImage,
    potentialPctOverride: c.potentialPctOverride,
    realisedPnlPctOverride: c.realisedPnlPctOverride,
    checkoutHeadline: c.checkoutHeadline ?? "",
    checkoutSubtext: c.checkoutSubtext ?? "",
  };
}

export function CallsProvider({ children }: { children: ReactNode }) {
  const fetchCalls = useServerFn(getPublishedCalls);
  const fetchContent = useServerFn(getCallContent);
  const fetchAdminCalls = useServerFn(adminListCalls);
  const saveCall = useServerFn(adminSaveCall);
  const publish = useServerFn(adminPublishCall);
  const relist = useServerFn(adminRelistCall);
  const close = useServerFn(adminCloseCall);
  const archive = useServerFn(adminArchiveCall);
  const duplicate = useServerFn(adminDuplicateCall);
  const deleteCallFn = useServerFn(adminDeleteCall);

  const location = useLocation();
  const isAdminRoute = location.pathname.startsWith("/admin");

  const [listedCalls, setCalls] = useState<StockCall[]>([]);
  const [loaded, setLoaded] = useState(false);
  // Paid sheets returned by the server, kept apart from the public list. The
  // list is re-fetched every 30s with paid fields withheld, so storing a paid
  // sheet inside it would blank the company and levels on the next refresh.
  const [paidSheets, setPaidSheets] = useState<Record<string, StockCall>>({});
  const pendingRestores = useRef(new Map<string, Promise<boolean>>());

  const calls = useMemo(
    () =>
      isAdminRoute
        ? listedCalls
        : listedCalls.map((c) => {
            const sheet = paidSheets[c.id];
            // Closed and free calls arrive complete, so the list wins for those.
            return sheet && c.access === "paid" && c.status === "live"
              ? { ...sheet, access: c.access, price: c.price }
              : c;
          }),
    [listedCalls, paidSheets, isAdminRoute],
  );
  const unlocked = useMemo(() => Object.keys(paidSheets), [paidSheets]);

  const refreshPublic = useCallback(async () => {
    const next = await fetchCalls();
    setCalls(next.map(toStockCall));
    setLoaded(true);
  }, [fetchCalls]);

  const refreshAdmin = useCallback(async () => {
    const next = await fetchAdminCalls();
    setCalls(next.map(toAdminStockCall));
    setLoaded(true);
  }, [fetchAdminCalls]);

  useEffect(() => {
    if (isAdminRoute) return;

    void refreshPublic().catch((err) => console.error("calls refresh", err));
    const timer = window.setInterval(
      () => void refreshPublic().catch((err) => console.error("calls refresh", err)),
      30_000,
    );
    return () => window.clearInterval(timer);
  }, [refreshPublic, isAdminRoute]);

  const storePaidSheet = useCallback((full: PublicCall) => {
    setPaidSheets((prev) => ({ ...prev, [full.id]: toStockCall(full) }));
    const ids = rememberedUnlocks();
    if (ids.includes(full.id)) return;
    try { window.localStorage.setItem(UNLOCK_KEY, JSON.stringify([...ids, full.id])); } catch {}
  }, []);

  const restore = useCallback((id: string) => {
    const pending = pendingRestores.current.get(id);
    if (pending) return pending;
    const request = fetchContent({ data: { callId: id } })
      .then((full) => {
        if (!full || full.locked) return false;
        storePaidSheet(full);
        return true;
      })
      .finally(() => pendingRestores.current.delete(id));
    pendingRestores.current.set(id, request);
    return request;
  }, [fetchContent, storePaidSheet]);

  // After a reload, bring back the sheets bought in this browser. The server
  // still decides access from the signed purchase cookie.
  useEffect(() => {
    if (isAdminRoute) return;
    for (const id of rememberedUnlocks()) {
      void restore(id).catch((err) => console.error("restore paid call", err));
    }
  }, [isAdminRoute, restore]);

  const createCall = useCallback(async (call: StockCall) => {
    const result = await saveCall({ data: { values: toInput(call) } });
    if (call.status === "live") await publish({ data: { callId: result.id } });
    await refreshAdmin();
  }, [saveCall, publish, refreshAdmin]);

  const updateCall = useCallback(async (id: string, patch: Partial<StockCall>) => {
    const current = calls.find((c) => c.id === id);
    if (!current) throw new Error("Call is no longer loaded. Refresh the Admin desk and try again.");
    const next = { ...current, ...patch };
    await saveCall({ data: { id, values: toInput(next) } });

    if (next.status === "live" && current.status !== "live") {
      await relist({ data: { callId: id } });
    } else if (next.status === "archived" && current.status !== "archived") {
      await archive({ data: { callId: id } });
    } else if (next.status === "closed" && current.status !== "closed") {
      if (!next.exitPrice || next.exitPrice <= 0) throw new Error("Enter an exit price before closing the call.");
      await close({ data: { callId: id, exitPrice: next.exitPrice } });
    }
    await refreshAdmin();
  }, [calls, saveCall, relist, archive, close, refreshAdmin]);

  const closeCall = useCallback(async (id: string, exitPrice: number) => {
    if (!exitPrice || exitPrice <= 0) throw new Error("Enter a valid exit price.");
    await close({ data: { callId: id, exitPrice } });
    await refreshAdmin();
  }, [close, refreshAdmin]);

  const archiveCall = useCallback(async (id: string) => {
    await archive({ data: { callId: id } });
    await refreshAdmin();
  }, [archive, refreshAdmin]);

  const publishCall = useCallback(async (id: string) => {
    await publish({ data: { callId: id } });
    await refreshAdmin();
  }, [publish, refreshAdmin]);

  const relistCall = useCallback(async (id: string) => {
    await relist({ data: { callId: id } });
    await refreshAdmin();
  }, [relist, refreshAdmin]);

  const deleteCall = useCallback(async (id: string) => {
    await deleteCallFn({ data: { callId: id } });
    await refreshAdmin();
  }, [deleteCallFn, refreshAdmin]);

  const duplicateCall = useCallback(async (id: string) => {
    const result = await duplicate({ data: { callId: id } });
    await refreshAdmin();
    return result;
  }, [duplicate, refreshAdmin]);

  const unlock = useCallback(async (id: string, accessToken?: string) => {
    // Never report success until the server has returned the real paid sheet.
    // A locked teaser here means access was not confirmed. The payment is
    // already taken at this point, so retry brief failures.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
      try {
        const full = await fetchContent({ data: { callId: id, accessToken } });
        if (full && !full.locked) {
          storePaidSheet(full);
          return full;
        }
      } catch (err) {
        console.error("unlock paid call", err);
      }
    }
    throw new Error("Payment was verified, but the full call could not be loaded.");
  }, [fetchContent, storePaidSheet]);

  const value = useMemo(() => ({
    calls,
    unlocked,
    loaded,
    restore,
    getCall: (id: string) => calls.find((c) => c.id === id),
    refreshAdmin,
    createCall,
    updateCall,
    closeCall,
    archiveCall,
    publishCall,
    relistCall,
    deleteCall,
    duplicateCall,
    unlock,
  }), [calls, unlocked, loaded, restore, refreshAdmin, createCall, updateCall, closeCall, archiveCall, publishCall, relistCall, deleteCall, duplicateCall, unlock]);

  return <CallsContext.Provider value={value}>{children}</CallsContext.Provider>;
}

export function useCalls() {
  const ctx = useContext(CallsContext);
  if (!ctx) throw new Error("useCalls must be used inside CallsProvider");
  return ctx;
}
