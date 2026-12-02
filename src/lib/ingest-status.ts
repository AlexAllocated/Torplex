export function acquisitionIsActive(request: { status: string }) {
  return !["complete", "paused", "cancelled", "settled"].includes(request.status);
}
