/**
 * Who ends a crew stop's wait (INF-15889's plan, part wait-owner): other
 * work, named by the report's waits_on and kept as blocks links; the first
 * mate; someone outside the captain and crew; or the captain.
 */
export const CREW_STOP_OWNERS = ["task", "firstmate", "outside", "captain"] as const;
export type CrewStopOwner = (typeof CREW_STOP_OWNERS)[number];
