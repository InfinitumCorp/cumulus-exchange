import { useCallback, useEffect, useRef, useState } from "react";
import { HTMLTable } from "@blueprintjs/core";
import { SIGN_IN_PROVIDERS, signIn } from "@/lib/auth/client";
import {
  DRIVE_API,
  DRIVE_BUCKET,
  driveHeaders,
  driveObjectUrl,
  type FileVersion,
  type Invite,
  parseInvites,
  parseShared,
  parseVersions,
  previewShareHref,
  refusalReason,
  type SharedFile,
  sharedObjectUrl,
} from "@/lib/exchange/drive-client";
import { nameMatches, openedMediaType, previewClassFor } from "@/lib/drive/preview-class";
import { deriveDriveKey, openContent, openName, SEAL_MEDIA_TYPE, sealContent, sealName, toArrayBuffer } from "@/lib/drive/seal";
import { StoragePlans } from "./storage-plans";

type ObjectRow = {
  object_key: string;
  size_bytes: number;
  content_type: string;
  sealed_name?: string | null;
  preview_class?: string | null;
  starred?: number;
};
type Usage = { usedBytes: number; maxBytes: number; maxFileBytes: number };
type Listed = ObjectRow & { label: string };
type Preview = { name: string; url: string; kind: string; text?: string };

type DriveToken = { token: string; expiresAt: string | null };

/**
 * A bearer for the cloud Drive, or null when this host has none.
 * `/api/drive/cid-token` is the signed-in person's Cumulus ID access token (the
 * cumulus-cloud Worker; the Edge Function verifies it). `/api/drive/dev-session`
 * is the local cloud-plane preview's demo token.
 */
async function fetchDriveToken(): Promise<DriveToken | null> {
  for (const path of ["cid-token", "dev-session"]) {
    try {
      const response = await fetch(`${DRIVE_API}/${path}`, { credentials: "same-origin", cache: "no-store" });
      if (!response.ok) continue;
      const body = (await response.json()) as { token?: string; expiresAt?: string | null };
      if (body.token) return { token: body.token, expiresAt: body.expiresAt ?? null };
    } catch {
      // Try the next source.
    }
  }
  return null;
}

/** Fetch a new token 30 seconds before this one expires, or every 4 minutes. */
function refreshDelay(expiresAt: string | null): number {
  const at = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  if (Number.isNaN(at)) return 240_000;
  return Math.max(15_000, at - Date.now() - 30_000);
}

/**
 * Cloud Drive when a token source answers (the Worker deploy or the local
 * cloud-plane preview). Otherwise the Better Auth session store (local bytes + PGLite).
 */
export function DriveView() {
  const [mode, setMode] = useState<"pending" | "cloud" | "session">("pending");

  useEffect(() => {
    let gone = false;
    fetchDriveToken().then((found) => {
      if (!gone) setMode(found ? "cloud" : "session");
    });
    return () => {
      gone = true;
    };
  }, []);

  if (mode === "cloud") return <CloudDriveView />;
  if (mode === "session") return <SessionDriveView />;
  return (
    <section className="pane">
      <p className="lede">Opening your Drive.</p>
    </section>
  );
}

function CloudDriveView() {
  const [token, setToken] = useState<string | null>(null);
  const [objects, setObjects] = useState<Listed[]>([]);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [notice, setNotice] = useState("Opening your Drive.");
  const [shareUrl, setShareUrl] = useState("");
  const [view, setView] = useState("files");
  const [prefix, setPrefix] = useState("");
  const [query, setQuery] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [key, setKey] = useState<CryptoKey | null>(null);
  const [sharePassword, setSharePassword] = useState("");
  const [maxDownloads, setMaxDownloads] = useState("");
  const [invite, setInvite] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [extra, setExtra] = useState("");
  const [note, setNote] = useState("");
  const [showNote, setShowNote] = useState(false);
  const [folderName, setFolderName] = useState("");
  const [history, setHistory] = useState<{ key: string; label: string; versions: FileVersion[] } | null>(null);
  const [invites, setInvites] = useState<Invite[] | null>(null);
  const [shared, setShared] = useState<SharedFile[] | null>(null);

  // Only the newest listing may land: switching views quickly must not let a slower,
  // older response overwrite the view the person is now looking at.
  const loadGeneration = useRef(0);
  // Same for History: a slow reply must not replace the panel of a file opened after it.
  const historyGeneration = useRef(0);
  // And for Invites: a slow reply must not reopen a closed panel or bring back a revoked row.
  const invitesGeneration = useRef(0);
  const sharedGeneration = useRef(0);
  // keepNotice: the reload after an action must not wipe that action's own message
  // ("X is stored.", "X was deleted.").
  const load = useCallback(async (access: string, nextView: string, driveKey: CryptoKey | null, keepNotice = false) => {
    const generation = ++loadGeneration.current;
    const headers = driveHeaders(access, "drive.read");
    const listUrl = `${driveObjectUrl(DRIVE_BUCKET)}?view=${encodeURIComponent(nextView === "photos" || nextView === "starred" || nextView === "trash" ? nextView : "active")}`;
    let labeled: Listed[];
    let measured: Usage;
    try {
      const [list, meter] = await Promise.all([
        fetch(listUrl, { headers }),
        fetch(`${DRIVE_API}/v1/usage`, { headers }),
      ]);
      if (!list.ok || !meter.ok) throw new Error("listing refused");
      const listed = (await list.json()) as { objects?: ObjectRow[] };
      measured = (await meter.json()) as Usage;
      labeled = await Promise.all((Array.isArray(listed.objects) ? listed.objects : []).map(async (object) => ({
        ...object,
        label: await visibleName(object, driveKey),
      })));
    } catch {
      // Offline, a non-JSON error page, or a refusal: the existing notice, not an
      // unhandled rejection.
      if (generation === loadGeneration.current) setNotice("Drive could not list this folder.");
      return;
    }
    if (generation !== loadGeneration.current) return;
    setObjects(labeled);
    setUsage(measured);
    if (!keepNotice) setNotice(labeled.length === 0 ? "This folder is empty." : "");
  }, []);

  useEffect(() => {
    let gone = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lapsed = false;
    const renew = async (first: boolean) => {
      const found = await fetchDriveToken();
      if (gone) return;
      if (!found) {
        setToken(null);
        setNotice("Sign in with Cumulus ID again to open your Drive.");
        // A renewal can fail on a network blip or a 5xx: keep trying, so the view comes
        // back by itself instead of staying dead until a reload.
        if (!first) {
          lapsed = true;
          timer = setTimeout(() => void renew(false), 30_000);
        }
        return;
      }
      setToken(found.token);
      if (lapsed) {
        lapsed = false;
        setNotice("");
      }
      if (first) await load(found.token, "files", null);
      timer = setTimeout(() => void renew(false), refreshDelay(found.expiresAt));
    };
    void renew(true);
    return () => {
      gone = true;
      if (timer) clearTimeout(timer);
    };
  }, [load]);

  async function unlock() {
    if (!passphrase) return;
    const next = await deriveDriveKey(passphrase, "cumulus-drive");
    setKey(next);
    setPassphrase("");
    if (token) await load(token, view, next);
    setNotice("New uploads are sealed on this device before they leave it.");
  }

  async function upload(file: File | undefined, folder = prefix) {
    if (!file || !token) return;
    setNotice(`Uploading ${file.name}.`);
    // A file that went away or cannot be read is a refused upload, not a stuck notice.
    const raw = await file.arrayBuffer().then((buffer) => new Uint8Array(buffer), () => null);
    if (!raw) {
      setNotice("That upload was refused.");
      return;
    }
    const previewClass = previewClassFor(file.type || "application/octet-stream", file.name);
    let body: Uint8Array = raw;
    let media = file.type || "application/octet-stream";
    let objectKey = `${folder}${file.name}`;
    const headers: Record<string, string> = {
      ...driveHeaders(token, "drive.write"),
      "x-cumulus-keep-version": "1",
      "x-cumulus-preview-class": previewClass,
    };
    if (key) {
      body = await sealContent(key, raw);
      media = SEAL_MEDIA_TYPE;
      objectKey = `${folder}files/${crypto.randomUUID()}`;
      headers["x-cumulus-sealed-name"] = await sealName(key, `${folder}${file.name}`);
    }
    headers["content-type"] = media;
    // A dropped connection is a refused upload, not a notice stuck on "Uploading"
    // (and, in a folder upload, not the end of the remaining files).
    const response = await fetch(driveObjectUrl(DRIVE_BUCKET, objectKey), { method: "PUT", headers, body: new Blob([toArrayBuffer(body)]) }).catch(() => null);
    if (!response) {
      setNotice("That upload was refused.");
      return;
    }
    if (!response.ok) {
      // A refusal says why (version limit, quota, file cap); a server fault stays generic.
      setNotice(response.status < 500 ? await refusalReason(response, "That upload was refused.") : "That upload was refused.");
      return;
    }
    setNotice(`${file.name} is stored.`);
    if (history?.key === objectKey) closeHistory(); // the overwrite added a version the panel lacks
    await load(token, view, key, true);
  }

  async function downloadBytes(objectKey: string, name = "", previewClass: string | null = null) {
    if (!token) return null;
    // Offline or a dropped body: a failed download, not an unhandled rejection.
    const response = await fetch(driveObjectUrl(DRIVE_BUCKET, objectKey), { headers: driveHeaders(token, "drive.read") }).catch(() => null);
    if (!response?.ok) return null;
    const bytes = await response.arrayBuffer().then((buffer) => new Uint8Array(buffer), () => null);
    if (!bytes) return null;
    const type = response.headers.get("content-type") || "application/octet-stream";
    // A file that will not open is a failed download.
    if (key && isSealed(type, bytes)) {
      try {
        // The server only saw the sealed type: take the opened type from the name so
        // sealed PDFs and videos preview (script-capable types stay octet-stream).
        return { bytes: await openContent(key, bytes), type: openedMediaType(name, previewClass) };
      } catch {
        return null;
      }
    }
    return { bytes, type };
  }

  async function download(object: Listed) {
    const file = await downloadBytes(object.object_key, object.label, object.preview_class ?? null);
    if (!file) {
      setNotice("Download failed.");
      return;
    }
    saveBlob(file.bytes, object.label, file.type);
  }

  async function openPreview(object: Listed) {
    const file = await downloadBytes(object.object_key, object.label, object.preview_class ?? null);
    if (!file) {
      setNotice("Preview failed.");
      return;
    }
    if (preview) URL.revokeObjectURL(preview.url);
    const kind = object.preview_class || previewClassFor(file.type, object.label);
    const text = kind === "text" || kind === "note" ? new TextDecoder().decode(file.bytes) : "";
    setPreview({ name: object.label, url: URL.createObjectURL(new Blob([toArrayBuffer(file.bytes)], { type: file.type })), kind, text });
  }

  async function share(objectKey: string) {
    if (!token) return;
    // Number("abc") is NaN, which JSON turns into null: the server would read that as
    // "no limit" and issue an unlimited link. Refuse anything but a positive whole number.
    const limit = maxDownloads.trim() ? Number(maxDownloads) : undefined;
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
      setNotice("Could not create a share link.");
      return;
    }
    const response = await fetch(`${DRIVE_API}/v1/shares`, {
      method: "POST",
      headers: { ...driveHeaders(token, "drive.share"), "content-type": "application/json" },
      body: JSON.stringify({
        bucket: DRIVE_BUCKET,
        key: objectKey,
        ttlSeconds: 900,
        password: sharePassword || undefined,
        maxDownloads: limit,
      }),
    }).catch(() => null);
    if (!response) {
      setNotice("Could not create a share link.");
      return;
    }
    if (!response.ok) {
      setNotice(await refusalReason(response, "Could not create a share link."));
      return;
    }
    const body = (await response.json().catch(() => null)) as { url?: unknown } | null;
    if (typeof body?.url !== "string") {
      setNotice("Could not create a share link.");
      return;
    }
    setShareUrl(body.url);
    setNotice("Share link expires in 15 minutes.");
  }

  async function parity(op: string, fields: Record<string, unknown>, purpose: "drive.read" | "drive.write" = "drive.write") {
    if (!token) return null;
    const response = await fetch(`${DRIVE_API}/v1/parity`, {
      method: "POST",
      headers: { ...driveHeaders(token, purpose), "content-type": "application/json" },
      body: JSON.stringify({ op, bucket: DRIVE_BUCKET, ...fields }),
    }).catch(() => null);
    if (!response) {
      setNotice("That Drive action was refused.");
      return null;
    }
    if (!response.ok) {
      setNotice(await refusalReason(response, "That Drive action was refused."));
      return null;
    }
    // Done, even if the body is not JSON: an empty object, never null (null means refused).
    return response.json().catch(() => ({}));
  }

  function closeHistory() {
    historyGeneration.current += 1;
    setHistory(null);
  }

  async function openHistory(fileKey: string, label: string) {
    const generation = ++historyGeneration.current;
    const body = await parity("versions", { key: fileKey });
    if (body === null || generation !== historyGeneration.current) return; // refused: parity already said why
    const versions = parseVersions(body);
    if (!versions) {
      setNotice("That Drive action was refused.");
      return;
    }
    setHistory({ key: fileKey, label, versions });
    setNotice(versions.length ? "" : "No earlier version.");
  }

  async function changeVersion(op: "restore-version" | "delete-version", versionId: string) {
    if (!token || !history) return;
    if (op === "delete-version" && !window.confirm(`Delete this earlier version of ${history.label}? This cannot be undone.`)) return;
    if ((await parity(op, { key: history.key, versionId })) === null) return;
    await openHistory(history.key, history.label);
    await load(token, view, key, true);
    setNotice(op === "restore-version" ? `${history.label} was restored.` : "That version was deleted.");
  }

  function closeInvites() {
    invitesGeneration.current += 1;
    setInvites(null);
  }

  async function openInvites() {
    if (!token) return;
    const generation = ++invitesGeneration.current;
    const response = await fetch(`${DRIVE_API}/v1/parity?op=grants`, { headers: driveHeaders(token, "drive.read") }).catch(() => null);
    const found = response?.ok ? parseInvites(await response.json().catch(() => null)) : null;
    if (generation !== invitesGeneration.current) return;
    if (!found) {
      setInvites(null);
      setNotice("Drive could not list your invites.");
      return;
    }
    setInvites(found);
    setNotice(found.length ? "" : "No one is invited.");
  }

  async function sendInvite(object: Listed) {
    const cid = invite.trim();
    if (!cid) {
      setNotice("Enter a Cumulus ID to invite.");
      return;
    }
    if ((await parity("invite", { key: object.object_key, cid, role: "viewer" })) === null) return;
    if (invites) await openInvites();
    setNotice(`${cid} can now view ${object.label}.`);
  }

  async function revokeInvite(entry: Invite, label: string) {
    if ((await parity("revoke-invite", { id: entry.id })) === null) return;
    await openInvites();
    setNotice(`${entry.cid} can no longer view ${label}.`);
  }

  function closeShared() {
    sharedGeneration.current += 1;
    setShared(null);
  }

  async function openShared() {
    if (!token) return;
    const generation = ++sharedGeneration.current;
    const response = await fetch(`${DRIVE_API}/v1/parity?op=shared`, { headers: driveHeaders(token, "drive.read") }).catch(() => null);
    const found = response?.ok ? parseShared(await response.json().catch(() => null)) : null;
    if (generation !== sharedGeneration.current) return;
    if (!found) {
      setShared(null);
      setNotice("Drive could not list the files shared with you.");
      return;
    }
    setShared(found);
    setNotice(found.length ? "" : "Nothing is shared with you.");
  }

  async function downloadShared(file: SharedFile) {
    if (!token) return;
    const name = file.key.slice(file.key.lastIndexOf("/") + 1) || "download";
    const response = await fetch(sharedObjectUrl(file), { headers: driveHeaders(token, "drive.read") }).catch(() => null);
    const bytes = response?.ok ? await response.arrayBuffer().then((buffer) => new Uint8Array(buffer), () => null) : null;
    if (!response || !bytes) {
      setNotice("Download failed.");
      return;
    }
    const type = response.headers.get("content-type") || "application/octet-stream";
    // The owner's passphrase never reaches this person, so sealed bytes would save as noise.
    if (isSealed(type, bytes)) {
      setNotice("That file is sealed with its owner's Drive passphrase and cannot be opened here.");
      return;
    }
    saveBlob(bytes, name, type);
  }

  async function showActivity() {
    if (!token) return;
    const read = async (op: string) => {
      const response = await fetch(`${DRIVE_API}/v1/parity?op=${op}`, { headers: driveHeaders(token, "drive.read") }).catch(() => null);
      return response?.ok ? ((await response.json().catch(() => null)) as Record<string, unknown> | null) : null;
    };
    const [activity, security] = await Promise.all([read("activity"), read("security")]);
    const events = (Array.isArray(activity?.events) ? activity.events : []) as { action: string; object_key: string | null; at: string }[];
    const report = { reason: typeof security?.reason === "string" ? security.reason : undefined };
    setExtra([report.reason, ...events.slice(0, 8).map((event) => `${event.at} ${event.action} ${event.object_key ?? ""}`)].filter(Boolean).join(" · "));
  }

  const shown = filterListing(objects, prefix, query, view);
  const localShare = shareUrl ? previewShareHref(shareUrl) : "";

  return (
    <section
      className="pane"
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault();
        const file = event.dataTransfer.files?.[0];
        if (file) void upload(file);
      }}
    >
      <div className="pane-head">
        <div>
          <h1 className="pane-title">Drive</h1>
          <p className="lede">
            Files stay in Cumulus Drive for {usage ? formatBytes(usage.usedBytes) : "…"} of{" "}
            {usage ? formatBytes(usage.maxBytes) : "the"} quota. Per file cap{" "}
            {usage ? formatBytes(usage.maxFileBytes) : "50 MB"}. Upload calls {DRIVE_API}.
          </p>
        </div>
      </div>
      <StoragePlans />
      <div className="actions">
        <label className="btn-primary">
          Upload
          <input type="file" hidden onChange={(event) => { void upload(event.target.files?.[0]); event.target.value = ""; }} />
        </label>
        <label className="btn">
          Folder
          <input
            type="file"
            hidden
            multiple
            ref={(node) => { if (node) node.setAttribute("webkitdirectory", ""); }}
            onChange={(event) => {
              const files = [...(event.target.files ?? [])];
              void (async () => {
                for (const file of files) {
                  const relative = file.webkitRelativePath || file.name;
                  const slash = relative.lastIndexOf("/");
                  const folder = slash >= 0 ? relative.slice(0, slash + 1) : "";
                  await upload(file, prefix + folder);
                }
              })();
              event.target.value = "";
            }}
          />
        </label>
        <button className="btn" type="button" onClick={() => { if (!folderName.trim()) return; void upload(new File(["{}"], ".keep", { type: "application/json" }), `${prefix}${folderName.trim()}/`); setFolderName(""); }}>
          New folder
        </button>
        <button className="btn" type="button" onClick={() => setShowNote((value) => !value)}>Note</button>
        {(["files", "photos", "starred", "trash"] as const).map((item) => (
          <button key={item} className="btn" type="button" onClick={() => { setView(item); closeHistory(); if (token) void load(token, item, key); }}>
            {item[0].toUpperCase() + item.slice(1)}
          </button>
        ))}
        <button className="btn" type="button" onClick={() => void showActivity()}>Activity</button>
        <button className="btn" type="button" onClick={() => void openInvites()}>Invites</button>
        <button className="btn" type="button" onClick={() => void openShared()}>Shared with me</button>
        {prefix ? <button className="btn" type="button" onClick={() => setPrefix(prefix.replace(/[^/]+\/$/, ""))}>Up</button> : null}
      </div>
      <div className="filters">
        <input className="search" aria-label="Search files" placeholder="Search" value={query} onChange={(event) => setQuery(event.target.value)} />
        <input className="field" aria-label="Drive passphrase" placeholder="Drive passphrase" type="password" value={passphrase} onChange={(event) => setPassphrase(event.target.value)} />
        <button className="btn" type="button" onClick={() => void unlock()}>Unlock</button>
        <input className="field" aria-label="Share password" placeholder="Share password" value={sharePassword} onChange={(event) => setSharePassword(event.target.value)} />
        <input className="field" aria-label="Download limit" placeholder="Download limit" value={maxDownloads} onChange={(event) => setMaxDownloads(event.target.value)} />
        <input className="field" aria-label="Folder name" placeholder="Folder name" value={folderName} onChange={(event) => setFolderName(event.target.value)} />
        <input className="field" aria-label="Cumulus ID" placeholder="cid_name" value={invite} onChange={(event) => setInvite(event.target.value)} />
      </div>
      {notice ? <p className="lede">{notice}</p> : null}
      {prefix ? <p className="mono">{prefix}</p> : null}
      {shareUrl ? <p className="mono"><a href={localShare}>{localShare}</a></p> : null}
      {extra ? <p className="lede">{extra}</p> : null}
      {showNote ? (
        <div className="card">
          <textarea className="field" aria-label="Note" placeholder="Encrypted note" value={note} onChange={(event) => setNote(event.target.value)} />
          <button className="btn" type="button" onClick={() => void upload(new File([note], `note-${Date.now()}.note`, { type: "text/plain" }))}>Save note</button>
        </div>
      ) : null}
      {preview ? (
        <div className="card">
          <p className="row-title">{preview.name}</p>
          {preview.kind === "image" ? <img alt="" src={preview.url} /> : null}
          {preview.kind === "pdf" ? <iframe title={preview.name} src={preview.url} /> : null}
          {preview.kind === "video" ? <video controls src={preview.url} /> : null}
          {preview.kind === "text" || preview.kind === "note" ? <pre className="mono">{preview.text}</pre> : null}
        </div>
      ) : null}
      {history && history.versions.length > 0 ? (
        <div className="card">
          <p className="row-title">Earlier versions of {history.label}</p>
          <HTMLTable compact striped className="drive-table">
            <thead>
              <tr>
                <th>Saved</th>
                <th>Size</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {history.versions.map((version) => (
                <tr key={version.id}>
                  <td>{version.createdAt.slice(0, 16).replace("T", " ")} UTC</td>
                  <td>{formatBytes(version.sizeBytes)}</td>
                  <td>
                    <div className="actions">
                      <button className="btn" type="button" onClick={() => void changeVersion("restore-version", version.id)}>Restore version</button>
                      <button className="btn" type="button" onClick={() => void changeVersion("delete-version", version.id)}>Delete version</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </HTMLTable>
          <button className="btn" type="button" onClick={closeHistory}>Close</button>
        </div>
      ) : null}
      {invites && invites.length > 0 ? (
        <div className="card">
          <p className="row-title">People you invited</p>
          <HTMLTable compact striped className="drive-table">
            <thead>
              <tr>
                <th>File</th>
                <th>Cumulus ID</th>
                <th>Role</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {invites.map((entry) => {
                // The listing has the readable (unsealed) name; a file outside this view shows its key.
                const label = (entry.bucket === DRIVE_BUCKET ? objects.find((object) => object.object_key === entry.key)?.label : undefined) ?? entry.key;
                return (
                  <tr key={entry.id}>
                    <td>{label}</td>
                    <td className="mono">{entry.cid}</td>
                    <td>{entry.role}</td>
                    <td>
                      <button className="btn" type="button" onClick={() => void revokeInvite(entry, label)}>Revoke invite</button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </HTMLTable>
          <button className="btn" type="button" onClick={closeInvites}>Close</button>
        </div>
      ) : null}
      {shared && shared.length > 0 ? (
        <div className="card">
          <p className="row-title">Shared with you</p>
          <HTMLTable compact striped className="drive-table">
            <thead>
              <tr>
                <th>File</th>
                <th>Role</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {shared.map((file) => (
                <tr key={file.id}>
                  <td>{file.key}</td>
                  <td>{file.role}</td>
                  <td>
                    <button className="btn" type="button" onClick={() => void downloadShared(file)}>Download shared file</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </HTMLTable>
          <button className="btn" type="button" onClick={closeShared}>Close</button>
        </div>
      ) : null}
      <HTMLTable compact striped className="drive-table">
        <thead>
          <tr>
            <th>Object</th>
            <th>Size</th>
            <th>Type</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {shown.folders.map((folder) => (
            <tr key={folder}>
              <td>{folder}/</td>
              <td />
              <td>folder</td>
              <td><button className="btn" type="button" onClick={() => setPrefix(`${prefix}${folder}/`)}>Open</button></td>
            </tr>
          ))}
          {shown.files.map((object) => (
            <tr key={object.object_key}>
              <td>{object.label}</td>
              <td>{formatBytes(object.size_bytes)}</td>
              <td>{object.preview_class || object.content_type}</td>
              <td>
                <div className="actions">
                  <button className="btn" type="button" onClick={() => void download(object)}>Download</button>
                  <button className="btn" type="button" onClick={() => void openPreview(object)}>Preview</button>
                  <button className="btn" type="button" onClick={() => void share(object.object_key)}>Share</button>
                  <button className="btn" type="button" onClick={() => { void (async () => { if (await parity("star", { key: object.object_key, starred: object.starred ? 0 : 1 }) && token) await load(token, view, key); })(); }}>Star</button>
                  <button className="btn" type="button" onClick={() => { void (async () => { if (await parity(view === "trash" ? "restore" : "trash", { key: object.object_key }) && token) await load(token, view, key); })(); }}>{view === "trash" ? "Restore" : "Trash"}</button>
                  <button className="btn" type="button" onClick={() => void sendInvite(object)}>Invite</button>
                  <button className="btn" type="button" onClick={() => { void share(object.object_key); setNotice("Mail delivery is deferred. The share link is the handoff."); }}>Mail</button>
                  <button className="btn" type="button" onClick={() => void openHistory(object.object_key, object.label)}>History</button>
                  <button className="btn" type="button" onClick={async () => {
                    if (!token) return;
                    const response = await fetch(driveObjectUrl(DRIVE_BUCKET, object.object_key), { method: "DELETE", headers: driveHeaders(token, "drive.write") }).catch(() => null);
                    setNotice(response?.ok ? `${object.label} was deleted.` : "Delete failed.");
                    if (response?.ok && history?.key === object.object_key) closeHistory();
                    if (response?.ok && invites) closeInvites();
                    if (response?.ok) await load(token, view, key, true);
                  }}>Delete</button>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </HTMLTable>
    </section>
  );
}


interface DriveFile {
  id: string;
  byteSize: number;
  mediaType: string;
  displayName: string;
  status: string;
  starred?: boolean;
}

interface ShareRow {
  id: string;
  expiresAt: string;
  revokedAt: string | null;
  token?: string;
}

function SessionDriveView() {
  const [signedIn, setSignedIn] = useState(false);
  const [files, setFiles] = useState<DriveFile[]>([]);
  const [notice, setNotice] = useState("");
  const [consent, setConsent] = useState(false);
  const [hours, setHours] = useState(24);
  const [shares, setShares] = useState<Record<string, ShareRow[]>>({});
  const [driveKey, setDriveKey] = useState<CryptoKey | null>(null);
  const [drivePassphrase, setDrivePassphrase] = useState("");
  const [quotaText, setQuotaText] = useState("");
  const [listView, setListView] = useState("files");

  // keepNotice: the reload after a refused action must not wipe the reason it was refused.
  async function refresh(next: CryptoKey | null = driveKey, nextView = listView, keepNotice = false) {
    const query = nextView === "files" ? "" : `?view=${nextView}`;
    const response = await fetch(`/api/drive/objects${query}`, { credentials: "include" }).catch(() => null);
    const body = ((await response?.json().catch(() => null)) ?? {}) as {
      objects?: DriveFile[];
      quota?: { bytesStored: number; quotaBytes: number };
      message?: string;
      error?: string;
    };
    if (!response || !response.ok) {
      setNotice(body.message ?? body.error ?? "Drive is unavailable");
      // Only a refused session means signed out; a 5xx or a dropped connection does not.
      if (response?.status === 401) setSignedIn(false);
      return;
    }
    setSignedIn(true);
    const objects = body.objects ?? [];
    if (next) {
      for (const file of objects) {
        if (file.displayName.startsWith("cmls1.")) {
          try {
            file.displayName = await openName(next, file.displayName);
          } catch {
            file.displayName = "Sealed file";
          }
        }
      }
    }
    setFiles(objects);
    if (body.quota) setQuotaText(`${formatBytes(body.quota.bytesStored)} of ${formatBytes(body.quota.quotaBytes)}`);
    if (!keepNotice) setNotice("");
  }

  // Back from Cumulus ID the session cookie is already set, so look for files at once.
  useEffect(() => {
    void refresh().catch(() => setSignedIn(false));
    // Mount-only: refresh is re-created every render and must not re-trigger this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Cumulus ID never gives this page a password, so sealing uses a separate Drive passphrase
  // (the same scheme as the access-link view): the key is derived on this device and never sent.
  async function unlockDrive() {
    if (!drivePassphrase) return;
    const next = await deriveDriveKey(drivePassphrase, "cumulus-drive");
    setDriveKey(next);
    setDrivePassphrase("");
    await refresh(next);
    setNotice("New uploads are sealed on this device before they leave it.");
  }

  async function upload(file: File) {
    let payload: BodyInit = file;
    let media = file.type || "application/octet-stream";
    let displayName = file.name;
    if (driveKey) {
      // A file that went away or cannot be read fails the upload, not the page.
      const raw = await file.arrayBuffer().then((buffer) => new Uint8Array(buffer), () => null);
      if (!raw) {
        setNotice("Upload failed");
        return;
      }
      const sealed = await sealContent(driveKey, raw);
      payload = new Blob([toArrayBuffer(sealed)]);
      media = SEAL_MEDIA_TYPE;
      displayName = await sealName(driveKey, file.name);
    }
    const response = await fetch("/api/drive/objects", {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": media,
        "idempotency-key": crypto.randomUUID(),
        // Percent-encoded: browsers refuse header values outside Latin-1 (e.g. Cyrillic file names).
        "x-display-name": encodeURIComponent(displayName),
        "x-display-name-encoding": "uri",
        "x-preview-class": previewClassFor(file.type || "application/octet-stream", file.name),
      },
      body: payload,
    }).catch(() => null);
    // A network error or a reply that is not JSON (e.g. a proxy's HTML 413) still tells the person.
    const body = response ? ((await response.json().catch(() => ({}))) as { message?: string; error?: string }) : {};
    if (!response?.ok) setNotice(body.message ?? body.error ?? "Upload failed");
    await refresh(driveKey, listView, !response?.ok).catch(() => undefined);
  }

  async function sessionOp(op: string, fields: Record<string, unknown>) {
    const response = await fetch("/api/drive/ops", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op, ...fields }),
    }).catch(() => null);
    if (!response?.ok) {
      const body = ((await response?.json().catch(() => null)) ?? {}) as { message?: string };
      setNotice(body.message ?? "That Drive action was refused.");
      return;
    }
    await refresh().catch(() => undefined);
  }

  async function download(id: string, filename: string) {
    // Offline or a dropped body: the existing failure notice, not an unhandled rejection.
    const response = await fetch(`/api/drive/objects/${id}`, { credentials: "include" }).catch(() => null);
    let blob = response?.ok ? await response.blob().catch(() => null) : null;
    if (!response || !blob) {
      setNotice("Download failed");
      return;
    }
    if ((response.headers.get("content-type") ?? "").startsWith(SEAL_MEDIA_TYPE)) {
      // Sealed in this browser: hand back the plaintext, never the ciphertext under the real name.
      if (!driveKey) {
        setNotice("Download failed");
        return;
      }
      try {
        blob = new Blob([toArrayBuffer(await openContent(driveKey, new Uint8Array(await blob.arrayBuffer())))]);
      } catch {
        setNotice("Download failed");
        return;
      }
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    // Revoking in the same tick can cancel the download in some browsers.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  async function remove(id: string) {
    // A refused delete says so (the file stays listed); it is not silently ignored.
    const response = await fetch(`/api/drive/objects/${id}`, { method: "DELETE", credentials: "include" }).catch(() => null);
    if (!response?.ok) setNotice(response ? await refusalReason(response, "That Drive action was refused.") : "That Drive action was refused.");
    await refresh(driveKey, listView, !response?.ok).catch(() => undefined);
  }

  async function share(id: string) {
    const response = await fetch(`/api/drive/objects/${id}/shares`, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ consent: true, expiresInSeconds: hours * 3600 }),
    }).catch(() => null);
    // A dropped connection or a non-JSON error page (proxy 502) is a failed share.
    const body = ((await response?.json().catch(() => null)) ?? {}) as ShareRow & { message?: string; error?: string };
    if (!response?.ok || typeof body.id !== "string") {
      setNotice(body.message ?? body.error ?? "Share failed");
      return;
    }
    setShares((current) => ({ ...current, [id]: [body, ...(current[id] ?? [])] }));
    setConsent(false);
  }

  async function revoke(objectId: string, shareId: string) {
    // Show the link as revoked only once the server has revoked it.
    const response = await fetch(`/api/drive/shares/${shareId}`, { method: "DELETE", credentials: "include" }).catch(() => null);
    if (!response || !response.ok) {
      setNotice(response ? await refusalReason(response, "Revoke failed") : "Revoke failed");
      return;
    }
    setShares((current) => ({
      ...current,
      [objectId]: (current[objectId] ?? []).map((item) =>
        item.id === shareId ? { ...item, revokedAt: new Date().toISOString(), token: undefined } : item,
      ),
    }));
  }

  return (
    <section className="pane">
      <div className="pane-head">
        <div>
          <h1 className="pane-title">Cumulus Drive</h1>
          <p className="lede">
            Private files for the signed-in account. Bytes stay on this server&apos;s disk. A share
            link is one file, expires, and stops working as soon as you revoke it. The demo ledger
            is a separate browser preview.
            {quotaText ? ` ${quotaText} used.` : ""}
          </p>
        </div>
      </div>
      {signedIn ? <StoragePlans /> : null}
      {notice ? <div className="notice">{notice}</div> : null}
      {!signedIn ? (
        <div className="card">
          <div className="actions">
            {SIGN_IN_PROVIDERS.map((p) => (
              <button
                key={p.providerId}
                className={p.create ? "btn" : "btn-primary"}
                type="button"
                onClick={() => {
                  void signIn(p.providerId, { callbackURL: "/" }).catch((err: unknown) =>
                    setNotice(err instanceof Error ? err.message : "Sign-in failed"),
                  );
                }}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <>
          <div className="actions">
            {(["files", "photos", "starred", "trash"] as const).map((item) => (
              <button key={item} className="btn" type="button" onClick={() => { setListView(item); void refresh(driveKey, item); }}>
                {item[0].toUpperCase() + item.slice(1)}
              </button>
            ))}
            <input className="field" aria-label="Drive passphrase" placeholder="Drive passphrase" type="password" value={drivePassphrase} onChange={(event) => setDrivePassphrase(event.target.value)} />
            <button className="btn" type="button" onClick={() => void unlockDrive()}>{driveKey ? "Unlocked" : "Unlock"}</button>
            <label className="btn">
              Upload
              <input
                type="file"
                hidden
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void upload(file);
                  event.target.value = "";
                }}
              />
            </label>
            <label className="lede">
              <input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} /> I
              consent to mint one expiring link for a file I select
            </label>
            <input
              className="field"
              aria-label="Share hours"
              type="number"
              min={1}
              max={168}
              value={hours}
              onChange={(event) => setHours(Number(event.target.value))}
            />
          </div>
          <div className="list">
            {files.length === 0 ? <p className="lede">No files yet.</p> : null}
            {files.map((file) => (
              <div key={file.id} className="row">
                <span>
                  <span className="row-title">{file.displayName}</span>
                  <span className="row-meta">
                    {" "}
                    {file.mediaType} · {file.byteSize} bytes · {file.status}
                  </span>
                  {(shares[file.id] ?? []).map((share) => (
                    <span key={share.id} className="row-meta">
                      {" "}
                      {share.revokedAt ? "revoked" : `token ${share.token ?? "hidden"} until ${share.expiresAt.slice(0, 16)}`}
                      {!share.revokedAt ? (
                        <button className="btn-quiet" type="button" onClick={() => revoke(file.id, share.id)}>
                          Revoke
                        </button>
                      ) : null}
                    </span>
                  ))}
                </span>
                <span className="actions">
                  <button className="btn" type="button" onClick={() => download(file.id, file.displayName)}>
                    Download
                  </button>
                  <button className="btn" type="button" disabled={!consent || file.status !== "stored"} onClick={() => share(file.id)}>
                    Share
                  </button>
                  <button className="btn" type="button" onClick={() => sessionOp(listView === "trash" ? "restore" : "trash", { id: file.id })}>
                    {listView === "trash" ? "Restore" : "Trash"}
                  </button>
                  <button className="btn" type="button" onClick={() => sessionOp("star", { id: file.id, starred: !file.starred })}>
                    Star
                  </button>
                  <button className="btn" type="button" onClick={() => remove(file.id)}>
                    Delete
                  </button>
                </span>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  );
}

/** Sealed: the declared type, or the full CMLS v1 header (a plain file that merely starts with "CM" is not). */
function isSealed(type: string, bytes: Uint8Array) {
  return type === SEAL_MEDIA_TYPE || (bytes.length > 4 && bytes[0] === 0x43 && bytes[1] === 0x4d && bytes[2] === 0x4c && bytes[3] === 0x53 && bytes[4] === 1);
}

function formatBytes(bytes: number) {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

async function visibleName(object: { object_key: string; sealed_name?: string | null }, driveKey: CryptoKey | null) {
  if (object.sealed_name && driveKey) {
    try {
      return await openName(driveKey, object.sealed_name);
    } catch {
      return "Sealed file";
    }
  }
  return object.sealed_name ? "Sealed file" : object.object_key;
}

function filterListing(objects: Listed[], prefix: string, query: string, view: string) {
  const folders = new Set<string>();
  const files: Listed[] = [];
  for (const object of objects) {
    const name = object.label;
    if (name.endsWith("/.keep")) {
      const folder = name.slice(prefix.length).replace(/\/\.keep$/, "");
      if (folder && !folder.includes("/")) folders.add(folder);
      continue;
    }
    if (view !== "trash" && !name.startsWith(prefix)) continue;
    const rest = name.startsWith(prefix) ? name.slice(prefix.length) : name;
    const slash = rest.indexOf("/");
    if (slash >= 0) folders.add(rest.slice(0, slash));
    else if (nameMatches(rest, query)) files.push({ ...object, label: rest });
  }
  return { folders: [...folders], files };
}

function saveBlob(bytes: Uint8Array, filename: string, type: string) {
  const url = URL.createObjectURL(new Blob([toArrayBuffer(bytes)], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}
