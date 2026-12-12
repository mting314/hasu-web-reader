import "../smokeBreak";
import React, { Suspense } from "react";
import ReactDOM from "react-dom/client";
import LiveBrowser from "./LiveBrowser";
import "../index.css";
import { installRemoteAssets } from "../remoteAssets";

installRemoteAssets();

// live.html?live=<id> opens that live; without one, the Fes×LIVE browser is the page (which then
// doesn't download three.js and the viewer).
const LiveViewer = React.lazy(() => import("./LiveViewer"));
const liveId = new URLSearchParams(window.location.search).get("live");

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {liveId ? (
      <Suspense fallback={null}>
        <LiveViewer liveId={liveId} />
      </Suspense>
    ) : (
      <LiveBrowser open currentLiveId={null} />
    )}
  </React.StrictMode>
);
