import * as THREE from "three";
// TEMPORARY: proves the CI smoke test fails when nothing is drawn (reverted in the next commit)
THREE.WebGLRenderer.prototype.render = function () {};
