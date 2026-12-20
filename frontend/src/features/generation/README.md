# Generation feature

The generation surface is native to VLO. The browser calls VLO's backend only;
the backend calls Radiance for model execution.

- `GenerationPanel.tsx` mounts `RadianceGenerationPanel`.
- `components/RadianceGenerationPanel.tsx` renders model-driven controls and
  ordered VLO asset references.
- `hooks/useRadianceGeneration.ts` owns capability loading, model swaps,
  bounded queue status, cancellation, and restart interruption.
- `services/radianceBackendApi.ts` is the VLO-only HTTP client.
- `services/GenerationDeliveryWebSocket.ts` consumes normalized Radiance
  events and the backend instance handshake.
- `radiance/` contains the versioned capability and delivery contracts.
- `pipeline/postprocessors/importAssets.ts` preserves Radiance provenance when
  completed outputs become VLO assets.

Legacy workflow graphs and ComfyUI metadata may remain in persisted projects
for compatibility, but they are not executed or replayed by this feature.
