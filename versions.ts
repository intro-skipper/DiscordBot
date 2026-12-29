const MANIFEST_BASE_URL =
  "https://cdn.jsdelivr.net/gh/intro-skipper/manifest@master";

interface ManifestPlugin {
  guid: string;
  name: string;
  overview: string;
  versions: {
    version: string;
    targetAbi: string;
    timestamp: string;
  }[];
}

interface SupportedVersion {
  jellyfinVersion: string;
  pluginVersion: string;
  targetAbi: string;
  lastUpdated: string;
}

// Cache the versions for 1 hour, or briefly if a line is missing or outdated
let cachedVersions: SupportedVersion[] | null = null;
let cacheExpiry = 0;
const CACHE_TTL = 60 * 60 * 1000; // 1 hour
const RETRY_TTL = 60 * 1000; // 1 minute
const MANIFEST_TIMEOUT_MS = 5_000;

// Last successfully fetched entry per line, used while its manifest is unavailable
const lastGoodVersions = new Map<string, SupportedVersion>();

async function fetchManifest(
  folder: string
): Promise<ManifestPlugin[] | null> {
  try {
    const response = await fetch(`${MANIFEST_BASE_URL}/${folder}/manifest.json`, {
      signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const manifest: unknown = await response.json();
    if (!Array.isArray(manifest)) throw new Error("Manifest is not a list");
    return manifest as ManifestPlugin[];
  } catch (error) {
    console.warn(`Could not fetch the ${folder} manifest:`, error);
    return null;
  }
}

// Supported Jellyfin lines, newest first; the first entry is the recommended upgrade target
// `folder` is the manifest directory; `name` is what users call that line. They differ
// for Jellyfin 12, where the "12.0" folder also holds builds for 12.1 and later.
const JELLYFIN_LINES = [
  { folder: "12.0", name: "12" },
  { folder: "10.11", name: "10.11" },
  { folder: "10.10", name: "10.10" },
] as const;

export async function getSupportedVersions(): Promise<SupportedVersion[]> {
  // Return cached versions if still valid
  if (cachedVersions && Date.now() < cacheExpiry) {
    return cachedVersions;
  }

  const versions: SupportedVersion[] = [];
  const manifests = await Promise.all(JELLYFIN_LINES.map((line) => fetchManifest(line.folder)));
  let complete = true;

  for (const [i, line] of JELLYFIN_LINES.entries()) {
    const manifest = manifests[i];
    if (!manifest) {
      complete = false;
      const lastGood = lastGoodVersions.get(line.folder);
      if (lastGood) versions.push(lastGood);
      continue;
    }

    // Find the Intro Skipper plugin by name
    const introSkipper = manifest.find(
      (plugin) => plugin.name === "Intro Skipper"
    );

    // Get the latest version (first in the array)
    const latest = introSkipper?.versions?.[0];
    if (!latest) {
      // The manifest loaded but no longer offers the plugin, so the old entry is wrong
      complete = false;
      lastGoodVersions.delete(line.folder);
      continue;
    }

    const version: SupportedVersion = {
      jellyfinVersion: line.name,
      pluginVersion: latest.version,
      targetAbi: latest.targetAbi,
      lastUpdated: latest.timestamp,
    };
    versions.push(version);
    lastGoodVersions.set(line.folder, version);
  }

  // Retry soon if a line is missing or outdated, rather than after the whole TTL
  cachedVersions = versions;
  cacheExpiry = Date.now() + (complete ? CACHE_TTL : RETRY_TTL);
  return versions;
}

// Remove trailing .0 from version (e.g., 10.11.6.0 -> 10.11.6)
function formatTargetAbi(targetAbi: string): string {
  return targetAbi.replace(/\.0$/, "");
}

// Describes the upgrade target, e.g. "the newest Jellyfin 12 release (12.4.0 or newer)"
export function formatRecommendedVersion(versions: SupportedVersion[]): string {
  const { name } = JELLYFIN_LINES[0];
  const newest = versions.find((v) => v.jellyfinVersion === name);
  const minimum = newest ? ` (${formatTargetAbi(newest.targetAbi)} or newer)` : "";
  return `the newest Jellyfin ${name} release${minimum}`;
}

export function formatSupportedVersions(versions: SupportedVersion[]): string {
  if (versions.length === 0) {
    return "Unable to fetch version information. Please check https://github.com/intro-skipper/intro-skipper for the latest requirements.";
  }

  const lines = versions.map((v) => {
    const date = new Date(v.lastUpdated).toLocaleDateString("en-US", {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
    const targetAbi = formatTargetAbi(v.targetAbi);
    return `- **Jellyfin ${v.jellyfinVersion}**: Requires ${targetAbi}+ (Plugin v${v.pluginVersion}, updated ${date})`;
  });

  return lines.join("\n");
}
