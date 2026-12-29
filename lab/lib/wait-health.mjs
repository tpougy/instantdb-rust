import { healthy, docker, container } from "./lab.mjs";
for (const n of ["node1", "node2", "node3"]) {
  try {
    await healthy(n, 90000);
  } catch (e) {
    console.error(docker("logs", "--tail", "40", container(n)));
    throw e;
  }
}
console.log("nodes healthy");
