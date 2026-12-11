import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode, SubmitEvent } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";

type Health = { webhook: "ok" | "disabled" | "changed" | "missing"; disabledAt?: number; holdedKey: "ok" | "invalid"; checkedAt: number };
type ConnectionView = {
  connectionId: string;
  moneiAccountId: string;
  mode: "test" | "live";
  treasuryId?: string;
  health: Health;
  moneiKey: "ok" | "refused" | "unknown";
};
type BookingView = {
  paymentId: string;
  invoiceId: string;
  state: "toBook" | "booked" | "failed" | "skipped";
  amount: number;
  paidAt: number;
  holdedStatus?: number;
  waitingFor?: "holdedQuotaReset";
  /** Only on unbooked bookings. */
  documentNumber?: string;
};
type Listing = {
  invoices: { invoiceId: string; documentNumber: string; approvedAt: number; payUrl: string; booking?: BookingView }[];
  unbooked: BookingView[];
  previous: { connectionId: string; disconnectedAt: number; purgeBy: number; bookings: BookingView[] }[];
};

class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Relative to the page, so a base path in the public URL keeps working.
const apiBase = new URL("api/", window.location.href);
const euros = new Intl.NumberFormat("es-ES", { style: "currency", currency: "EUR" });
const revokeHint =
  'The connector uses the MONEI API key of this connection to record payments for 30 days, or while "Previous connection" shows a payment (90 days at most). After that, revoke it in MONEI (Settings → API Access, the "Holded" key).';

async function request(path: string, { method = "GET", body }: { method?: string; body?: unknown } = {}) {
  const response = await fetch(new URL(path, apiBase), {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const result = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new ApiError(response.status, result?.error ?? "The request failed. Try again.");
  }
  return response;
}

/** Starts Connect with MONEI; the broker sends the browser back to `/api/connect/callback`. */
async function startConnect(body: { holdedKey: string; mode: "live" | "test" } | Record<string, never>) {
  const { url } = (await (await request("connect/start", { method: "POST", body })).json()) as { url: string };
  window.location.assign(url);
}

function readMessage(error: unknown) {
  return error instanceof Error ? error.message : "The request failed. Try again.";
}

function formatDate(epochMs: number) {
  return new Date(epochMs).toLocaleString();
}

function describeBooking(booking?: BookingView) {
  if (!booking) return "Not paid yet";
  if (booking.state === "booked") return "Recorded in Holded";
  if (booking.state === "skipped") return "Refunded, not recorded";
  if (booking.state === "failed") {
    return `Not recorded: Holded refused it${booking.holdedStatus ? ` (status ${booking.holdedStatus})` : ""}`;
  }
  return booking.waitingFor === "holdedQuotaReset" ? "Paid, waiting for the Holded quota reset" : "Paid, recording in Holded";
}

function KeyForm({
  label,
  name,
  submitLabel,
  busy,
  onSubmit,
}: {
  label: string;
  name: string;
  submitLabel: string;
  busy: boolean;
  onSubmit: (value: string) => Promise<void>;
}) {
  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const value = String(new FormData(form).get(name) ?? "").trim();
    if (!value) return;
    await onSubmit(value);
    form.reset();
  }
  return (
    <form className="inline" onSubmit={submit} autoComplete="off">
      <label className="field">
        {label}
        <input type="password" name={name} autoComplete="new-password" required />
      </label>
      <button type="submit" disabled={busy}>
        {submitLabel}
      </button>
    </form>
  );
}

function SignedOut({ notice, onSignedIn }: { notice?: string; onSignedIn: (message?: string) => void }) {
  const [error, setError] = useState("");
  const [isBusy, setIsBusy] = useState(false);
  const [signInWith, setSignInWith] = useState<"holdedKey" | "moneiKey">("holdedKey");
  const [mode, setMode] = useState<"live" | "test">("live");
  const [isUsingApiKey, setIsUsingApiKey] = useState(false);

  async function run(action: () => Promise<string | undefined>) {
    setIsBusy(true);
    setError("");
    try {
      onSignedIn(await action());
    } catch (error) {
      setError(readMessage(error));
    } finally {
      setIsBusy(false);
    }
  }

  function connect(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const holdedKey = String(form.get("holdedKey")).trim();
    if (!isUsingApiKey) {
      void run(async () => {
        await startConnect({ holdedKey, mode });
        return undefined;
      });
      return;
    }
    void run(async () => {
      const response = await request("connection", {
        method: "POST",
        body: { holdedKey, moneiKey: String(form.get("moneiKey")).trim() },
      });
      const { webhookError } = (await response.json()) as { webhookError?: string };
      return webhookError && `Connected, but the Holded webhook was not created: ${webhookError}`;
    });
  }

  return (
    <>
      {notice && <p role="status" className="notice">{notice}</p>}
      {error && <p role="alert" className="error">{error}</p>}
      <section className="panel">
        <h2>Sign in</h2>
        <fieldset className="choice" disabled={isBusy}>
          <label>
            <input type="radio" checked={signInWith === "holdedKey"} onChange={() => setSignInWith("holdedKey")} />
            Holded API key
          </label>
          <label>
            <input type="radio" checked={signInWith === "moneiKey"} onChange={() => setSignInWith("moneiKey")} />
            MONEI API key
          </label>
        </fieldset>
        <KeyForm
          key={signInWith}
          label={signInWith === "holdedKey" ? "Holded API key" : "MONEI API key (pk_test_ or pk_live_)"}
          name="key"
          submitLabel="Sign in"
          busy={isBusy}
          onSubmit={(value) =>
            run(async () => {
              await request("session", { method: "POST", body: { [signInWith]: value } });
              return undefined;
            })
          }
        />
      </section>
      <section className="panel">
        <h2>New connection</h2>
        <p>Every approved Holded invoice gets a MONEI pay link. Paid invoices are recorded in Holded.</p>
        <form className="editor" onSubmit={connect} autoComplete="off">
          <fieldset disabled={isBusy}>
            <label className="field">
              Holded API key
              <input type="password" name="holdedKey" autoComplete="new-password" required />
            </label>
            {isUsingApiKey ? (
              <>
                <label className="field">
                  MONEI API key (pk_test_ or pk_live_)
                  <input type="password" name="moneiKey" autoComplete="new-password" required />
                </label>
                <button type="submit">Connect with an API key</button>
                <button type="button" className="link" onClick={() => setIsUsingApiKey(false)}>
                  Connect with MONEI instead
                </button>
              </>
            ) : (
              <>
                <div className="choice">
                  <label>
                    <input type="radio" checked={mode === "live"} onChange={() => setMode("live")} />
                    Live
                  </label>
                  <label>
                    <input type="radio" checked={mode === "test"} onChange={() => setMode("test")} />
                    Test
                  </label>
                </div>
                <button type="submit">Connect with MONEI</button>
                <button type="button" className="link" onClick={() => setIsUsingApiKey(true)}>
                  Use a MONEI API key instead
                </button>
              </>
            )}
          </fieldset>
        </form>
      </section>
    </>
  );
}

function Warnings({ connection, busy, onRecreate }: { connection: ConnectionView; busy: boolean; onRecreate: () => void }) {
  const { health } = connection;
  const warnings: ReactNode[] = [];
  if (connection.moneiKey === "refused") warnings.push("MONEI refused the stored API key. Replace it below.");
  if (connection.moneiKey === "unknown") warnings.push("The MONEI API key could not be checked right now.");
  if (health.holdedKey === "invalid") warnings.push("Holded refused the stored API key. Enter a new Holded key below.");
  if (health.webhook === "disabled") {
    warnings.push(
      `Holded disabled the webhook on ${formatDate(health.disabledAt ?? health.checkedAt)}. Invoices approved since then have no pay link. The connector enables the webhook again once a day.`,
    );
  }
  if (health.webhook === "changed") {
    warnings.push(
      "The address or the events of the Holded webhook were changed in Holded. Invoices approved since then may have no pay link. The connector tries to set the webhook back once a day. If this warning stays, remove the invoice events from any other Holded integration.",
    );
  }
  if (health.webhook === "missing") {
    warnings.push(
      <span key="missing">
        The Holded webhook is missing, so new invoices get no pay link.{" "}
        <button type="button" disabled={busy} onClick={onRecreate}>
          Recreate webhook
        </button>
      </span>,
    );
  }
  return warnings.map((warning, index) => (
    <p role="alert" className="warning" key={index}>
      {warning}
    </p>
  ));
}

function BookingRows({
  bookings,
  busy,
  onRetry,
}: {
  bookings: BookingView[];
  busy: boolean;
  onRetry?: (booking: BookingView) => void;
}) {
  return (
    <ul className="list">
      {bookings.map((booking) => (
        <li className="row" key={booking.paymentId}>
          <span>
            {booking.documentNumber && <strong>{booking.documentNumber} · </strong>}
            {euros.format(booking.amount / 100)} · paid {formatDate(booking.paidAt)} · MONEI payment {booking.paymentId} ·{" "}
            {describeBooking(booking)}
          </span>
          {onRetry && booking.state === "failed" && (
            <button type="button" disabled={busy} onClick={() => onRetry(booking)}>
              Retry
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

type Run = (action: () => Promise<unknown>, done?: string) => Promise<void>;

function SettingsPanel({
  connection,
  busy,
  run,
  onChanged,
}: {
  connection: ConnectionView;
  busy: boolean;
  run: Run;
  onChanged: () => Promise<void>;
}) {
  const [treasuries, setTreasuries] = useState<{ id: string; name: string }[]>();
  // After a Holded key change, a late answer of the first load would list the old company's accounts.
  const latestLoad = useRef(0);

  function loadTreasuries() {
    const load = ++latestLoad.current;
    const show = (list: { id: string; name: string }[]) => {
      if (load === latestLoad.current) setTreasuries(list);
    };
    return request("treasuries")
      .then(async (response) => show(((await response.json()) as { treasuries: { id: string; name: string }[] }).treasuries))
      .catch(() => show([]));
  }

  useEffect(() => {
    void loadTreasuries();
  }, []);

  function update(body: Record<string, string>, done: string, after?: () => Promise<void>) {
    void run(async () => {
      await request("connection", { method: "PUT", body });
      await onChanged();
      await after?.();
    }, done);
  }

  return (
    <section className="panel">
      <h2>Settings</h2>
      <p>
        {connection.mode === "test" ? "Test" : "Live"} · MONEI account {connection.moneiAccountId}
      </p>
      <label className="field">
        Holded treasury account for recorded payments
        <select
          disabled={busy || !treasuries}
          value={connection.treasuryId ?? ""}
          onChange={(event) => {
            if (event.currentTarget.value) update({ treasuryId: event.currentTarget.value }, "Treasury account saved.");
          }}
        >
          <option value="" disabled>
            Holded default
          </option>
          {treasuries?.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <KeyForm
        label="New Holded API key"
        name="holdedKey"
        submitLabel="Replace Holded key"
        busy={busy}
        // A key of another company may come with its own treasury accounts.
        onSubmit={async (holdedKey) => update({ holdedKey }, "Holded API key replaced.", loadTreasuries)}
      />
      <div className="actions">
        <button type="button" disabled={busy} onClick={() => void run(() => startConnect({}))}>
          Reconnect with MONEI
        </button>
      </div>
      <KeyForm
        label="New MONEI API key (same account)"
        name="moneiKey"
        submitLabel="Replace MONEI key"
        busy={busy}
        onSubmit={async (moneiKey) => update({ moneiKey }, "MONEI API key replaced.")}
      />
    </section>
  );
}

function ConnectionPanel({
  listing,
  busy,
  run,
  onReloadListing,
  onSignedOut,
}: {
  listing?: Listing;
  busy: boolean;
  run: Run;
  onReloadListing: () => void;
  onSignedOut: (notice?: string) => void;
}) {
  const [isConfirmingDisconnect, setIsConfirmingDisconnect] = useState(false);

  return (
    <section className="panel">
      <h2>Connection</h2>
      <div className="actions">
        <button type="button" disabled={busy} onClick={() => void run(async () => {
          await request("session", { method: "DELETE" });
          onSignedOut();
        })}>
          Sign out
        </button>
        {!isConfirmingDisconnect && (
          <button
            type="button"
            className="danger"
            disabled={busy}
            onClick={() => {
              setIsConfirmingDisconnect(true);
              onReloadListing();
            }}
          >
            Disconnect
          </button>
        )}
      </div>
      {isConfirmingDisconnect && (
        <div className="confirm">
          {!listing && <p role="status">Loading the payments not recorded yet…</p>}
          {listing && listing.unbooked.length > 0 && (
            <>
              <p role="alert">These payments are not recorded in Holded yet. Record the refused ones by hand:</p>
              <BookingRows bookings={listing.unbooked} busy={busy} />
            </>
          )}
          {listing?.unbooked.length === 0 && <p>Every payment is recorded in Holded.</p>}
          <p>Pay links stop working at once. Late payments are still recorded for 30 days.</p>
          <div className="actions">
            <button type="button" className="danger" disabled={busy || !listing} onClick={() => void run(async () => {
              await request("connection", { method: "DELETE" });
              onSignedOut(`Disconnected. ${revokeHint}`);
            })}>
              Confirm disconnect
            </button>
            <button type="button" disabled={busy} onClick={() => setIsConfirmingDisconnect(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

function Dashboard({
  connection,
  onChanged,
  onSignedOut,
}: {
  connection: ConnectionView;
  onChanged: () => Promise<void>;
  onSignedOut: (notice?: string) => void;
}) {
  const [listing, setListing] = useState<Listing>();
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [isBusy, setIsBusy] = useState(false);

  const loadListing = useCallback(async () => {
    setListing((await (await request("invoices")).json()) as Listing);
  }, []);

  useEffect(() => {
    void loadListing().catch((error: unknown) => setError(readMessage(error)));
  }, [loadListing]);

  async function run(action: () => Promise<unknown>, done?: string) {
    setIsBusy(true);
    setError("");
    setStatus("");
    try {
      await action();
      if (done) setStatus(done);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return onSignedOut("Your session ended. Sign in again.");
      setError(readMessage(error));
    } finally {
      setIsBusy(false);
    }
  }

  function retry(booking: BookingView, connectionId?: string) {
    void run(async () => {
      await request(`bookings/${encodeURIComponent(booking.paymentId)}/retry`, {
        method: "POST",
        body: connectionId ? { connectionId } : undefined,
      });
      await loadListing();
    }, "The booking will be recorded in Holded in the next few minutes.");
  }

  async function copyLink(payUrl: string) {
    try {
      await navigator.clipboard.writeText(payUrl);
      setStatus("Pay link copied.");
    } catch {
      setError('Could not copy the link. Copy the address of its "Pay link" instead.');
    }
  }

  const failed = listing?.unbooked.filter(({ state }) => state === "failed") ?? [];

  return (
    <>
      {error && <p role="alert" className="error">{error}</p>}
      {status && <p role="status" className="notice">{status}</p>}
      {connection.mode === "test" && (
        <p className="banner">
          Test mode: test payments are recorded as real collections in the connected Holded account.
        </p>
      )}
      <Warnings
        connection={connection}
        busy={isBusy}
        onRecreate={() => void run(async () => {
          await request("connection/webhook", { method: "POST" });
          await onChanged();
        }, "The Holded webhook is set up.")}
      />

      {failed.length > 0 && (
        <section className="panel">
          <h2>Needs attention</h2>
          <p>Holded refused these payments. Record them by hand in Holded, or fix the cause and press Retry.</p>
          <BookingRows bookings={failed} busy={isBusy} onRetry={(booking) => retry(booking)} />
        </section>
      )}

      <section className="panel">
        <h2>Invoices</h2>
        {!listing && <p role="status">Loading invoices…</p>}
        {listing?.invoices.length === 0 && <p>No approved invoices yet. Approve an invoice in Holded to get its pay link.</p>}
        <ul className="list">
          {listing?.invoices.map((invoice) => (
            <li className="row" key={invoice.invoiceId}>
              <span>
                <strong>{invoice.documentNumber}</strong> · {describeBooking(invoice.booking)}
              </span>
              <span className="actions">
                <a href={invoice.payUrl} target="_blank" rel="noreferrer">
                  Pay link
                </a>
                <button type="button" onClick={() => void copyLink(invoice.payUrl)}>
                  Copy link
                </button>
              </span>
            </li>
          ))}
        </ul>
      </section>

      {listing?.previous.map((previous) => (
        <section className="panel" key={previous.connectionId}>
          <h2>Previous connection</h2>
          <p>
            Disconnected on {formatDate(previous.disconnectedAt)}. These payments are not recorded in Holded yet. Kept until{" "}
            {formatDate(previous.purgeBy)} at the latest.
          </p>
          <BookingRows bookings={previous.bookings} busy={isBusy} onRetry={(booking) => retry(booking, previous.connectionId)} />
        </section>
      ))}

      <SettingsPanel connection={connection} busy={isBusy} run={run} onChanged={onChanged} />

      <ConnectionPanel
        listing={listing}
        busy={isBusy}
        run={run}
        onReloadListing={() => {
          // The unbooked list must be current: it is the merchant's last view of it.
          setListing(undefined);
          void run(loadListing);
        }}
        onSignedOut={onSignedOut}
      />
    </>
  );
}

function App() {
  const [connection, setConnection] = useState<ConnectionView | "signedOut">();
  const [notice, setNotice] = useState<string>();

  const loadConnection = useCallback(async () => {
    try {
      setConnection((await (await request("connection")).json()) as ConnectionView);
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) setNotice(readMessage(error));
      setConnection("signedOut");
    }
  }, []);

  useEffect(() => {
    void loadConnection();
  }, [loadConnection]);

  return (
    <main className="layout">
      <h1>MONEI for Holded</h1>
      {connection === undefined && <p role="status">Loading…</p>}
      {connection === "signedOut" && (
        <SignedOut
          notice={notice}
          onSignedIn={(message) => {
            setNotice(message);
            void loadConnection();
          }}
        />
      )}
      {connection && connection !== "signedOut" && (
        <>
          {notice && <p role="status" className="notice">{notice}</p>}
          <Dashboard
            key={connection.connectionId}
            connection={connection}
            onChanged={loadConnection}
            onSignedOut={(message) => {
              setNotice(message);
              setConnection("signedOut");
            }}
          />
        </>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
