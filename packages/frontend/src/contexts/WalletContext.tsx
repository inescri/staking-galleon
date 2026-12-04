import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { OdinBalance, OdinConnectedUser } from "odin-connect";
import { useGameDispatch } from "./useGame";
import {
  WalletContext,
  type TokenUnits,
  type WalletContextValue,
} from "./useWallet";
import { createGameActor } from "../canister/actor";
import { APP_CANISTER_ID, TOKEN_ID } from "../canister/config";
import { odin } from "../odin/client";
import { useOdinState } from "../odin/useOdinState";
import {
  connectErrorText,
  deriveAuthStatus,
  logoutText,
} from "../odin/authStatus";
import { parseGameConfig } from "../utils/game";

function computeTokenBalance(token: OdinBalance): number {
  const divisor = Math.pow(10, token.divisibility + token.decimals);
  return Number(token.balance) / divisor;
}

/** How long `refreshBalanceUntilChanged` keeps re-fetching a settling balance. */
const SETTLE_ATTEMPTS = 8;
const SETTLE_INTERVAL_MS = 1500;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wraps the app and exposes the Odin Connect session. All auth is delegated
 * to the `odin-connect` SDK: it owns the popup / redirect round trip,
 * verification and localStorage persistence. This provider only renders from
 * the SDK's state store (`useOdinState`) — it never awaits `connect()`, so the
 * same code works when a wallet in-app browser redirects to Odin and reloads.
 */
export function WalletProvider({ children }: { children: ReactNode }) {
  const state = useOdinState();
  const { user: connectedUser, request, logoutReason } = state;
  const status = deriveAuthStatus(state);
  const dispatch = useGameDispatch();
  const [token, setToken] = useState<TokenUnits | null>(null);
  // The user whose balance and ships have been fetched at least once.
  const [hydratedUser, setHydratedUser] = useState<OdinConnectedUser | null>(
    null,
  );
  // True while a post-action poll (`refreshBalanceUntilChanged`) is running.
  const [isSettling, setIsSettling] = useState(false);
  // The last balance actually fetched from Odin (null = none / cleared).
  // Separate from reducer state so a failed fetch, which resets the
  // displayed balance, is not mistaken for a change.
  const lastBalanceUnitsRef = useRef<bigint | null>(null);

  // The game rules are public: load them once so the form can render stakes
  // and durations before (and without) a wallet.
  useEffect(() => {
    if (APP_CANISTER_ID === "") return;
    let cancelled = false;
    const load = async () => {
      try {
        const config = await createGameActor().get_config();
        if (!cancelled) {
          dispatch({ type: "SET_RULES", payload: parseGameConfig(config) });
        }
      } catch (err) {
        console.error("Failed to fetch game config:", err);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [dispatch]);

  const applyBalance = useCallback(
    (tokenBalance: OdinBalance | null) => {
      if (tokenBalance) {
        lastBalanceUnitsRef.current = tokenBalance.balance;
        setToken({
          decimals: tokenBalance.decimals,
          divisibility: tokenBalance.divisibility,
        });
        dispatch({
          type: "SET_BALANCE",
          payload: {
            balance: computeTokenBalance(tokenBalance),
            balanceUnits: tokenBalance.balance,
          },
        });
      } else {
        lastBalanceUnitsRef.current = null;
        setToken(null);
        dispatch({
          type: "SET_BALANCE",
          payload: { balance: 0, balanceUnits: 0n },
        });
      }
    },
    [dispatch],
  );

  const fetchBalancesAndShips = useCallback(
    async (user: OdinConnectedUser) => {
      // The Odin API balance, the caller's ships and the rules are
      // independent; fetch them concurrently and handle each on its own.
      const actor = createGameActor(user.getIdentity() ?? undefined);
      const [balanceResult, shipsResult, configResult] =
        await Promise.allSettled([
          user.getBalance(TOKEN_ID),
          actor.get_my_ships(),
          actor.get_config(),
        ]);
      // The SDK can log out (or switch users) while these are in flight:
      // never put a previous user's balance or ships back on screen.
      if (odin.user !== user) return;

      if (balanceResult.status === "fulfilled") {
        applyBalance(balanceResult.value);
      } else {
        console.error("Failed to fetch token balance:", balanceResult.reason);
        dispatch({
          type: "SET_BALANCE",
          payload: { balance: 0, balanceUnits: 0n },
        });
      }

      if (shipsResult.status === "fulfilled") {
        dispatch({ type: "SYNC_SHIPS", payload: shipsResult.value });
      } else {
        console.error("Failed to fetch ships:", shipsResult.reason);
      }

      if (configResult.status === "fulfilled") {
        dispatch({
          type: "SET_RULES",
          payload: parseGameConfig(configResult.value),
        });
      } else {
        console.error("Failed to fetch game config:", configResult.reason);
      }
    },
    [dispatch, applyBalance],
  );

  // Load balances whenever the connected user changes: a fresh connect, a
  // restored session, or a redirect result after reload. `isRestoring` stays
  // true until this first fetch has settled. With no user, clear the last
  // user's balance and ships: the SDK can log out on its own (signed out on
  // odin.fun, expired key) without `disconnectWallet` running.
  useEffect(() => {
    if (!connectedUser) {
      lastBalanceUnitsRef.current = null;
      setToken(null);
      dispatch({
        type: "SET_BALANCE",
        payload: { balance: 0, balanceUnits: 0n },
      });
      dispatch({ type: "SYNC_SHIPS", payload: [] });
      return;
    }
    let cancelled = false;
    const load = async () => {
      try {
        await fetchBalancesAndShips(connectedUser);
      } catch (err) {
        console.error("Failed to load wallet state:", err);
      }
      if (!cancelled) setHydratedUser(connectedUser);
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [connectedUser, fetchBalancesAndShips, dispatch]);

  const connectWallet = useCallback(() => {
    // Fire and forget: the outcome lands in `state` (popup or redirect). The
    // SDK never surfaces an unhandled rejection for an ignored promise.
    // `requires_api` gets an odin-api key: with it the SDK checks the session
    // on every load and focus (`sessionCheckIntervalMs` in `odin/client.ts`)
    // and logs the user out when they log out on odin.fun or the key expires.
    void odin.connect({
      requires_api: true,
      requires_delegation: true,
      targets: APP_CANISTER_ID === "" ? [] : [APP_CANISTER_ID],
    });
  }, []);

  const refreshBalances = useCallback(async () => {
    if (connectedUser) {
      await fetchBalancesAndShips(connectedUser);
    }
  }, [connectedUser, fetchBalancesAndShips]);

  /**
   * Re-fetch the Odin balance until it differs from the last fetched value.
   * For actions that settle asynchronously on Odin (a buy): the balance the
   * API returns right after the request's `success` is usually still the old
   * one. Balance only — ships and rules are untouched by such actions. Stops
   * when the user disconnects or changes; a failed attempt is skipped, not
   * treated as a change. Gives up quietly after `SETTLE_ATTEMPTS`.
   */
  const refreshBalanceUntilChanged = useCallback(async () => {
    const user = connectedUser;
    if (!user) return;
    const before = lastBalanceUnitsRef.current;
    setIsSettling(true);
    try {
      for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt++) {
        if (attempt > 0) await sleep(SETTLE_INTERVAL_MS);
        if (odin.user !== user) return;
        let tokenBalance: OdinBalance | null;
        try {
          tokenBalance = await user.getBalance(TOKEN_ID);
        } catch (err) {
          console.error("Failed to fetch token balance:", err);
          continue;
        }
        if (odin.user !== user) return;
        applyBalance(tokenBalance);
        if ((tokenBalance?.balance ?? null) !== before) return;
      }
    } finally {
      setIsSettling(false);
    }
  }, [connectedUser, applyBalance]);

  // The user becomes null in state; the load effect above clears the wallet.
  const disconnectWallet = useCallback(() => {
    odin.disconnect();
  }, []);

  const isHydrating = connectedUser !== null && hydratedUser !== connectedUser;

  // A failed connect explains itself; otherwise, while disconnected, say why
  // the SDK logged the user out (signed out on odin.fun, or expired).
  const connectionError = useMemo(() => {
    if (status === "error") return connectErrorText(request);
    if (status === "disconnected") return logoutText(logoutReason);
    return null;
  }, [status, request, logoutReason]);

  const value = useMemo<WalletContextValue>(
    () => ({
      connectedUser,
      identity: connectedUser?.getIdentity() ?? null,
      principal: connectedUser?.principal || "",
      isConnecting: status === "connecting",
      isRestoring: status === "restoring" || isHydrating,
      token,
      connectionError,
      request,
      connectWallet,
      disconnectWallet,
      refreshBalances,
      refreshBalanceUntilChanged,
      isSettling,
    }),
    [
      connectedUser,
      status,
      isHydrating,
      token,
      connectionError,
      request,
      connectWallet,
      disconnectWallet,
      refreshBalances,
      refreshBalanceUntilChanged,
      isSettling,
    ],
  );

  return (
    <WalletContext.Provider value={value}>{children}</WalletContext.Provider>
  );
}
