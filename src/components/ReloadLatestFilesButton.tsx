import { RefreshCw } from "lucide-react";
import { refreshAssets } from "../remoteAssets";

/** Reloads the page with every file fetched fresh past the browser's cache (remoteAssets.refreshAssets). */
export function ReloadLatestFilesButton({ className, iconSize }: { className: string; iconSize: number }) {
  return (
    <button
      onClick={refreshAssets}
      className={className}
      title="Reload the page with every file fetched fresh, not from the browser's cache: use it if something still looks broken after the site was updated"
    >
      <RefreshCw size={iconSize} /> Reload latest files
    </button>
  );
}
