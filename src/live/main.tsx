import React from "react";
import ReactDOM from "react-dom/client";
import LiveViewer from "./LiveViewer";
import LiveBrowser from "./LiveBrowser";
import "../index.css";
import { installRemoteAssets } from "../remoteAssets";

installRemoteAssets();

// live.html?live=<id> opens that live; without one, the Fes×LIVE browser is the page.
const liveId = new URLSearchParams(window.location.search).get("live");

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {liveId ? <LiveViewer liveId={liveId} /> : <LiveBrowser open currentLiveId={null} />}
  </React.StrictMode>
);
