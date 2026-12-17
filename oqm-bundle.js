import { patchVideo } from "./patch.js";
import { runPipeline } from "./pipeline.js";
import { silentTail } from "./silentTail.js";
export async function runOqmProcess(file) {
  const part1 = await patchVideo(file);
  const part2 = await runPipeline(part1.blob);
  const result = await silentTail(part2);
  return result;
}
