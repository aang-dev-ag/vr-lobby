/** Printed by the checks when a file is over its length limit; the rule itself is in AGENTS.md. */
export const FILE_LENGTH_RULE =
  'File length limit: the only allowed fix is to spawn a subagent that reorganizes this file and all code connected to it ' +
  'into modules by best practice. Never join or compact lines or skip the check. Only if splitting makes no rational sense, ' +
  'ask the user: the limit is raised only with their approval. ' +
  'Read "Guardrail: file length limits" in AGENTS.md first.';
