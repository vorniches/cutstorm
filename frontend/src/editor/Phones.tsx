/** Letting a phone in: the panel on the computer, and the page of a phone that has no key. */
import qrcode from "qrcode-generator";
import { useEffect, useMemo, useState } from "react";
import { ApiError, call, type Phone } from "../project/api";
import { report } from "../project/store";
import { Icon, Sure } from "./ui";

type Code = { code: string; port: number; url: string | null; other: string | null };
type State = { phones: Phone[]; code: string | null };

function Qr({ text }: { text: string }) {
  const { d, size } = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    let d = "";
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
    return { d, size: n };
  }, [text]);
  return (
    <svg className="qr" viewBox={`-3 -3 ${size + 6} ${size + 6}`} role="img" aria-label="QR code for the phone" data-testid="qr" data-text={text} shapeRendering="crispEdges">
      <path d={`M-3-3h${size + 6}v${size + 6}h-${size + 6}z`} fill="#fff" /><path d={d} fill="#000" />
    </svg>
  );
}

export function PhonePanel({ onClose }: { onClose: () => void }) {
  const [code, setCode] = useState<Code | null>(null);
  const [phones, setPhones] = useState<Phone[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [byAddress, setByAddress] = useState(false);
  const [waited, setWaited] = useState(false);

  useEffect(() => {
    let live = true;
    const fresh = () => call<Code>("/api/phones/code", "POST").then((c) => live && setCode(c)).catch((e) => live && setError(e.message));
    void fresh();
    // Asking keeps the code alive, and shows when a phone has used it.
    const poll = setInterval(async () => {
      const s = await call<State>("/api/phones?panel=true").catch(() => null);
      if (!live || !s) return;
      setPhones(s.phones);
      if (!s.code) void fresh();
    }, 2500);
    void call<State>("/api/phones").then((s) => live && setPhones(s.phones)).catch(() => {});
    const hint = setTimeout(() => setWaited(true), 25_000);
    return () => {
      live = false;
      clearInterval(poll);
      clearTimeout(hint);
      void call("/api/phones/code", "DELETE").catch(() => {});
    };
  }, []);

  const address = code && (byAddress ? code.other : code.url);
  const remove = (id: string) => void call(`/api/phones/${id}`, "DELETE").then(() => setPhones((p) => p.filter((x) => x.id !== id))).catch(report);

  return (
    <div className="shade" onClick={onClose}>
      <div className="dialog" role="dialog" aria-label="Phone" onClick={(e) => e.stopPropagation()} data-testid="phone-panel">
        <header><h2>Edit on your phone</h2><button type="button" className="icon" onClick={onClose} aria-label="Close"><Icon name="close" /></button></header>
        {error && <p className="error">{error}</p>}
        {code && address && <>
          <Qr text={`${address}#${code.code}`} />
          <p>Point the phone's camera at the code. The phone has to be on the same Wi-Fi as this computer.</p>
          <p className="hint">Or open <b>{address.replace(/^http:\/\/|\/$/g, "")}</b> and type <b data-testid="phone-code">{code.code}</b></p>
          {code.other && <button type="button" className="text" onClick={() => setByAddress(!byAddress)}>{byAddress ? "Use the computer's name" : "The page does not open? Try the other address"}</button>}
        </>}
        {code && !address && (
          <p className="error" data-testid="phone-host">Cut/Storm runs in a container and cannot tell the address of this computer. Start it with PHONE_HOST set to that address, for example PHONE_HOST=192.168.1.20.</p>
        )}
        {waited && !phones.length && address && (
          <p className="hint">Still nothing? The firewall of this computer may ask to let Cut/Storm accept connections: allow it. Guest networks often keep devices apart; the phone's own hotspot works then.</p>
        )}
        {phones.length > 0 && <>
          <h3>Paired</h3>
          <ul className="phones">{phones.map((p) => (
            <li key={p.id} data-testid="paired-phone"><span>{p.name}<small>since {new Date(p.paired_at * 1000).toLocaleDateString()}</small></span>
              <Sure question="Remove?" onYes={() => remove(p.id)} id="remove-phone">Remove</Sure></li>
          ))}</ul>
        </>}
        <p className="hint">The connection is not encrypted. Use it at home, not on a public network.</p>
      </div>
    </div>
  );
}

export const claim = (code: string) => call<{ name: string }>("/api/phones/claim", "POST", { code });

export function PairPage({ problem, onPaired }: { problem: string | null; onPaired: () => void }) {
  const [code, setCode] = useState("");
  const [error, setError] = useState(problem);
  const [busy, setBusy] = useState(false);
  return (
    <form className="pair" data-testid="pair-page" onSubmit={async (e) => {
      e.preventDefault();
      setBusy(true);
      try {
        await claim(code);
        onPaired();
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "The computer cannot be reached.");
      }
      setBusy(false);
    }}>
      <img src="/apple-touch-icon.png" alt="" width={72} height={72} />
      <h1>Pair this phone</h1>
      <p>On the computer press Phone in Cut/Storm, then type the code it shows.</p>
      <input value={code} onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6))} autoCapitalize="characters"
        autoComplete="one-time-code" autoCorrect="off" spellCheck={false} aria-label="Code" data-testid="pair-code" />
      <button className="primary wide" disabled={code.length < 6 || busy} data-testid="pair-submit">Pair</button>
      {error && <p className="error">{error}</p>}
    </form>
  );
}
