import { readGrant, setGrant } from "./config.ts";

const LASTS_MS = 30 * 60 * 1000;

export const allowPublish = ({ name, now = Date.now() }: { name: string; now?: number }) => {
  const expiresAt = now + LASTS_MS;
  setGrant({ name, grant: { expiresAt, uploaded: 0 } });
  return expiresAt;
};

export const claimVersion = ({ name, version, now = Date.now() }: { name: string; version: string; now?: number }) => {
  const grant = readGrant(name);
  if (grant == null || now >= grant.expiresAt) return `publishing needs the user's approval. Ask them to run on the Mac: orca-vm allow-publish ${name}. Then run the same publish again`;
  if (grant.version != null && grant.version !== version) return `the approval was for one version and ${grant.version} took it. For ${version}, ask the user to run on the Mac: orca-vm allow-publish ${name}`;
  setGrant({ name, grant: { ...grant, version } });
  return undefined;
};

export const settleUpload = ({ name, isUploaded }: { name: string; isUploaded: boolean }) => {
  const grant = readGrant(name);
  if (grant == null) return;
  if (isUploaded) setGrant({ name, grant: { ...grant, uploaded: grant.uploaded + 1 } });
  else if (grant.uploaded === 0) setGrant({ name, grant: { expiresAt: grant.expiresAt, uploaded: 0 } });
};
