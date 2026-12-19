# HyperFrames sync record

Glintmotion's engine is a fork of [HyperFrames](https://github.com/heygen-com/hyperframes)
(Apache 2.0, HeyGen). Upstream history is merged, never squashed or overwritten, so every
upstream commit keeps its author and licence. Run `node scripts/check-upstream.mjs` to see how
far behind the fork is and which files need a human decision. It adds
HyperFrames' release tags to the repository and changes nothing else.

| Date       | HyperFrames | Upstream commit | Merged onto            |
| ---------- | ----------- | --------------- | ---------------------- |
| 2026-12-19 | v0.10.49    | `cbd684ee73`    | `45bcf523a5` (v0.9.58) |

## What v0.10.49 conflicted with, and what was kept

Both sides were combined in every file below. The two generated files (`bun.lock`,
`skills-manifest.json`) were regenerated.

| File                                                         | Kept from Glintmotion                                |
| ------------------------------------------------------------ | ---------------------------------------------------- |
| `packages/cli/src/commands/add.ts`                           | `--registry` for a single install                    |
| `packages/cli/src/registry/resolver.ts`                      | Glintmotion's retry when a name is missing           |
| `packages/cli/src/commands/{compare,snapshot}.ts`            | `--variables`, batch rows, frame callbacks           |
| `packages/cli/src/server/studioServer.ts`                    | frames prepared in advance inside the app            |
| `packages/cli/src/utils/check{Browser,Pipeline}.ts`          | checks with variables, samples of text at rest       |
| `packages/engine/src/utils/gpuEncoder.ts`                    | VideoToolbox constant quality when FFmpeg accepts it |
| `packages/lint/src/hyperframeLinter.ts`, `rules/gsap.ts`     | the motion-quality rules                             |
| `packages/producer/src/services/render/stages/probeStage.ts` | variable values and defaults per scope               |
| `packages/studio/src/components/ui/HyperframesLogo.tsx`      | the Glintmotion mark                                 |
| `packages/studio/src/player/components/PlayerControls.tsx`   | skip buttons from the live playhead                  |
| `packages/{player,studio}` Vitest configs                    | happy-dom's storage on Node 25 and later             |
| `packages/cli/src/whisper/sherpa.test.ts`                    | resolved temp paths on macOS                         |

## Adjustments the new version required

- Registry installs are limited to `compositions`, `assets`, `models` and `lib`. The app reads the
  effects catalog that installs under `lib/glintmotion`, and its own library installs there too.
- `motion-quality`, our own skill, is listed on every surface upstream now checks. It is exempt
  from the HyperFrames usage beacon.
- Upstream tests that assert a product choice expect Glintmotion's: its mark, and GPU encoding on
  by default.

## Going back

The state before this sync is `45bcf523a5`. `git revert -m 1 <merge commit>` undoes a published
sync without rewriting history. Revert that revert before merging upstream again.
