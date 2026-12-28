import { useEffect, useMemo, useState } from "react";

import { useDaemon, useDaemonState } from "../client/context";
import { useQuery, useQueryStatus } from "../client/useQuery";
import { encodeQr, qrPath } from "../state/qr";

const nothing = {};
const quietZone = 4;

function drawingOf(text: string): { path: string; size: number } | null {
  try {
    const matrix = encodeQr(text);
    return { path: qrPath(matrix), size: matrix.length + 2 * quietZone };
  } catch (error) {
    if (error instanceof RangeError) {
      return null;
    }
    throw error;
  }
}

export function QrCode({ text }: { text: string }) {
  const drawing = useMemo(() => drawingOf(text), [text]);
  if (!drawing) {
    return (
      <p className="settings-error-text" role="alert">
        The pairing link is too long for a QR code. Shorten the public URL or the Access client
        secret.
      </p>
    );
  }
  const { path, size } = drawing;
  return (
    <>
      <svg
        className="pairing-code"
        viewBox={`${-quietZone} ${-quietZone} ${size} ${size}`}
        shapeRendering="crispEdges"
        role="img"
        aria-label="Pairing code"
      >
        <path d={path} />
      </svg>
      <p className="pairing-note">Scan this code with Chaldea on your phone. It works once.</p>
    </>
  );
}

function PairingCode({ revision }: { revision: number }) {
  const [expired, setExpired] = useState(0);
  const { data, error, pending } = useQueryStatus("pairing.issue", nothing, {
    revision: `${revision}:${expired}`,
    report: false,
  });
  const expiresAt = data?.expiresAt;
  useEffect(() => {
    if (expiresAt !== undefined) {
      const remaining = Math.max(Date.parse(expiresAt) - Date.now(), 0);
      const timer = setTimeout(() => setExpired((count) => count + 1), remaining);
      return () => clearTimeout(timer);
    }
  }, [expiresAt]);
  if (error !== null) {
    return (
      <p className="settings-error-text" role="alert">
        {error}
      </p>
    );
  }
  return data && !pending ? (
    <QrCode text={data.pairingUrl} />
  ) : (
    <div className="pairing-code" aria-busy />
  );
}

function SetupGuide() {
  return (
    <div className="pairing-guide">
      <p>
        Not configured. Set <code>listen</code> and <code>publicUrl</code> in{" "}
        <code>~/.config/chaldea/server.json</code>, then restart Chaldea.
      </p>
      <pre className="pairing-example">{`{
  "listen": "127.0.0.1:7420",
  "publicUrl": "https://chaldea.example.com"
}`}</pre>
    </div>
  );
}

export function PairingDetails() {
  const daemon = useDaemon();
  const { changes, paired: updated } = useDaemonState((state) => state.pairing);
  const [opened] = useState(changes);
  const pairing = useQuery("pairing.info", nothing);
  if (!pairing) {
    return <p className="menu-empty">Loading…</p>;
  }
  if (!pairing.configured) {
    return <SetupGuide />;
  }
  const { publicUrl } = pairing;
  const paired = updated ?? pairing.paired;
  const justPaired = paired && changes !== opened;
  return (
    <div className="pairing">
      {!justPaired && <PairingCode revision={changes} />}
      <p className="pairing-url">{publicUrl}</p>
      {paired && (
        <div className="pairing-status">
          <span role="status">Paired</span>
          <button
            type="button"
            className="button"
            data-click-guard
            data-variant="tertiary"
            data-negative
            onClick={() => void daemon.attempt("pairing.revoke", {})}
          >
            Unpair
          </button>
        </div>
      )}
    </div>
  );
}
