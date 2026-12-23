import { standInDnsSd } from "./dnsSdStandIn";

/**
 * What a phone test home's core reads from its process, set before the core starts: the connection's
 * loopback port, a dns-sd stand-in that finds no Mac nearby, and the switch that serves every runtime's
 * crewmates the app's tools rather than commands, as a journey's hermetic start does (`hermeticEnv`,
 * tests/e2e/launch.ts). The home's core runs at a release version, where every crewmate is served
 * commands (docs/axi-commands.md, "The switch"), and the stand-in model's crewmates call emit_card and
 * report as tools, so on commands their cards never reach the home.
 */
export function setPhoneHomeEnv(port: number): void {
  process.env.INFINITARY_CONNECTION_LOOPBACK_PORT = String(port);
  process.env.INFINITARY_DNS_SD = standInDnsSd([]);
  process.env.INFINITARY_APP_TOOL_COMMANDS = "none";
}
