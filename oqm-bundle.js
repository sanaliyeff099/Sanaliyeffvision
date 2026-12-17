import { patchVideo } from "./patch.js";
import { runPipeline } from "./pipeline.js";
import { silentTail } from "./silentTail.js";

export async function runOqmProcess(file) {
  // 1. Əvvəlcə patch tətbiq olunur
  const part1 = await patchVideo(file);

  // 2. Pipeliner vasitəsilə kodlaşdırılır
  const part2 = await runPipeline(part1.blob);

  // 3. Sonda silent tail baytları əlavə olunur
  const result = await silentTail(part2);

  return result;
}
