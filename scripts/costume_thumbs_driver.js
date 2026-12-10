/**
 * Render the cast editor's costume thumbnails with the choreo viewer itself, in the browser.
 *
 * Open a live paused at a moment its members stand facing the audience, e.g.
 *   live.html?live=fes-20251031&t=900
 * start scripts/costume_thumbs_receiver.py, evaluate this file in the page (devtools console, or
 * Playwright's page.addScriptTag), then run
 *   await __renderCostumeThumbs({ slot: 1031, t: 900 })
 * It puts each exported costume of public/data/live_costumes.json on the slot through the cast
 * (LiveStage.setCast: the recorded pose on that costume's body), hides everyone else and the floor,
 * frames her whole body from the audience side, and POSTs a 3:4 crop of the canvas to the receiver.
 * `ids` limits it to some costumes; each costume is freed again after its picture. Reload the page
 * afterwards: it leaves the stage set up for this.
 */
window.__renderCostumeThumbs = async ({ slot = 1031, t = 900, ids = null, receiver = "http://127.0.0.1:8799", size = [300, 400] } = {}) => {
  const stage = window.__liveStage;
  if (!stage) throw new Error("no __liveStage: open a live first");
  const catalog = await fetch("/data/live_costumes.json").then((r) => r.json());
  const todo = ids ?? catalog.costumes.filter((c) => c.exported).map((c) => c.id);
  for (const m of stage.members.values()) stage.setVisible(m.cid, m.cid === slot);
  stage.floor.visible = false;
  stage.grid.visible = false;
  stage.scene.background.set("#1c2230");
  const crop = document.createElement("canvas");
  [crop.width, crop.height] = size;
  const done = [];
  const failed = [];
  for (const id of todo) {
    stage.setCast(new Map([[slot, { costume: id }]]));
    const start = performance.now();
    // the model, and a frame drawn with it (its textures uploaded)
    while ((stage.pendingStageModels(t).length || stage.rigsLoading()) && performance.now() - start < 90000) {
      stage.update(t);
      await new Promise((r) => setTimeout(r, 250));
    }
    const m = stage.members.get(slot);
    const rig = m.ready.get(id);
    if (!rig?.model) {
      failed.push(id);
      continue;
    }
    for (let i = 0; i < 3; i++) {
      stage.update(t); // a few frames: textures upload, the camera's damping settles
      await new Promise((r) => requestAnimationFrame(r));
    }
    const target = m.hips.clone().setY(0.84);
    const a = stage.audience.clone().setY(0).normalize();
    stage.controls.target.copy(target);
    stage.camera.position.copy(target).addScaledVector(a, 3.2).add({ x: 0, y: 0.1, z: 0 });
    stage.controls.update();
    stage.update(t);
    const src = stage.renderer.domElement; // read in the same task as the render (no preserveDrawingBuffer)
    const sh = src.height;
    const sw = (sh * size[0]) / size[1];
    crop.getContext("2d").drawImage(src, (src.width - sw) / 2, 0, sw, sh, 0, 0, size[0], size[1]);
    const blob = await new Promise((r) => crop.toBlob(r, "image/webp", 0.85));
    const res = await fetch(`${receiver}/thumb/${id}`, { method: "POST", body: blob, headers: { "Content-Type": "image/webp" } });
    (res.ok ? done : failed).push(id);
    stage.unloadRig(m, id, rig); // its GPU memory: 200 costumes would not fit
  }
  return { done: done.length, failed };
};
