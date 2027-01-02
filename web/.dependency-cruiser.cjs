/** @type {import('dependency-cruiser').IConfiguration} */
/** What the page and the bridge's side say to each other: types that both ends are written against. */
const AGENT_LINK_TYPES = '^src/agents/(?:agentLink|linkFrames|agentChat|bridgeSettings|voices/templateLink)\\.ts$';

module.exports = {
  forbidden: [
    {
      name: 'no-circular-value',
      severity: 'error',
      comment: 'Avoid runtime circular imports between modules.',
      from: { path: '^src/', pathNot: '\\.(?:test|testhelper)\\.ts$' },
      to: { circular: true, dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'no-web-to-tools-or-crates',
      severity: 'error',
      comment: 'Production web/src code must not import from tools/, crates/, or sidecars/.',
      from: { path: '^src/', pathNot: '\\.(?:test|testhelper)\\.ts$' },
      to: { path: '(?:^|/)(?:tools|crates|sidecars)/' },
    },
    {
      name: 'protocol-is-leaf',
      severity: 'error',
      comment: 'src/protocol/ is a leaf module and must not depend on sibling subsystems.',
      from: { path: '^src/protocol/', pathNot: '\\.(?:test|testhelper)\\.ts$' },
      to: { path: '^src/', pathNot: '^src/(?:protocol|shared)/' },
    },
    {
      name: 'avatar-behind-contract',
      severity: 'error',
      comment: 'src/avatar/ stays behind FaceDriver/AvatarRenderer (may use protocol/, the UI library and xr/hands.ts only).',
      from: { path: '^src/avatar/', pathNot: '\\.(?:test|testhelper)\\.ts$' },
      to: { path: '^src/', pathNot: '^src/(?:avatar/|protocol/|ui/|xr/hands\\.ts$)' },
    },
    {
      name: 'shared-is-leaf',
      severity: 'error',
      comment: 'src/shared/ has the small helpers that every folder may use, so it depends on nothing.',
      from: { path: '^src/shared/', pathNot: '\\.(?:test|testhelper)\\.ts$' },
      to: { path: '^src/', pathNot: '^src/shared/' },
    },
    {
      name: 'net-core-boundary',
      severity: 'error',
      comment: 'src/net/ must not gain new dependencies on optional feature modules (ratcheted for IDEA-08).',
      from: { path: '^src/net/', pathNot: '\\.(?:test|testhelper)\\.ts$' },
      to: {
        path: '^src/',
        pathNot: [
          '^src/net/',
          '^src/protocol/',
          '^src/shared/',
          // Existing ratcheted imports in webrtcPeer.ts (do not add new ones; shrink during IDEA-08):
          '^src/screen/shareQuality\\.ts$',
          '^src/world/(?:messages|stateCodec|types)\\.ts$',
          '^src/world/assets/assetTransfer\\.ts$',
        ],
      },
    },
    {
      name: 'scene-no-feature-leak',
      severity: 'error',
      comment: 'src/scene/ owns rendering/XR shell and must not import world/, games/, agents/, persona/, agentUi/, net/, audio/, live/, or main.ts.',
      from: { path: '^src/scene/', pathNot: '\\.(?:test|testhelper)\\.ts$' },
      to: { path: '^src/(?:world|games|agents|persona|agentUi|net|audio|live)/|^src/main\\.ts$' },
    },
    {
      name: 'ui-is-leaf',
      severity: 'error',
      comment: 'src/ui/ is the common UI library (docs/UI-COMPONENTS.md): it imports no feature. From scene/ only the pointer stack, the choice of a free spot and types.',
      from: { path: '^src/ui/', pathNot: '\\.(?:test|testhelper)\\.ts$' },
      to: { path: '^src/', pathNot: ['^src/ui/', '^src/shared/', '^src/scene/(?:panelStack|openSpot)\\.ts$'], dependencyTypesNot: ['type-only'] },
    },
    {
      name: 'ui-behind-its-own-door',
      severity: 'error',
      comment: 'Only src/ui/ and the prototype language use @openuidev/lang-core, so that the basis can be replaced.',
      from: { path: '^src/', pathNot: ['^src/ui/openui/', '^src/world/prototypes/sceneLibrary\\.ts$', '\\.(?:test|testhelper)\\.ts$'] },
      to: { path: '@openuidev' },
    },
    {
      name: 'xr-no-feature-leak',
      severity: 'error',
      comment: 'src/xr/ must not import world/, games/, agents/, persona/, agentUi/, net/, audio/, screen/, live/, or main.ts.',
      from: { path: '^src/xr/', pathNot: '\\.(?:test|testhelper)\\.ts$' },
      to: { path: '^src/(?:world|games|agents|persona|agentUi|net|audio|screen|live)/|^src/main\\.ts$' },
    },
    {
      name: 'core-free-of-agent-code',
      severity: 'error',
      comment:
        'src/minimalBridge/, src/speech/, src/games/folder/ and the host/ folders of agents/, agentUi/ and persona/ are loaded on demand (docs/MINIMAL-BRIDGE-PLAN.md): scene/, xr/, ui/, net/ and protocol/ never import them.',
      from: { path: '^src/(?:scene|xr|ui|net|protocol)/' },
      to: { path: '^src/(?:minimalBridge|speech|games/folder|(?:agents|agentUi|persona)/host)/' },
    },
    {
      name: 'speech-knows-no-agents',
      severity: 'error',
      comment:
        "src/speech/ turns sound into text and text into sound, for whoever asks. Of the bridge it knows the link's types, and nothing of agents, personas, tools or panels.",
      from: { path: '^src/speech/', pathNot: '\\.(?:test|testhelper)\\.ts$' },
      to: {
        path: '^src/(?:minimalBridge|agents|persona|agentUi|scene|xr|net|live|games)/|^src/main\\.ts$',
        pathNot: ['^src/minimalBridge/(?:contracts|wire)\\.ts$', AGENT_LINK_TYPES],
      },
    },
    {
      name: 'panel-knows-no-agents',
      severity: 'error',
      comment:
        "src/agentUi/host/ runs an agent's panel for whoever owns it: of the bridge it knows the shared types, and nothing of how agents, personas or speech work.",
      from: { path: '^src/agentUi/host/', pathNot: '\\.(?:test|testhelper)\\.ts$' },
      to: { path: '^src/(?:minimalBridge|agents|persona|speech|net|live|games)/|^src/main\\.ts$', pathNot: ['^src/minimalBridge/contracts\\.ts$', AGENT_LINK_TYPES] },
    },
    {
      name: 'bridge-folder-is-the-link',
      severity: 'error',
      comment:
        'src/minimalBridge/ is the link to the PC and what is read through it. Who uses it is above it: agents (src/agents/), personas, panels and games.',
      from: { path: '^src/minimalBridge/', pathNot: '\\.(?:test|testhelper)\\.ts$' },
      to: { path: '^src/(?:agents|games|scene|xr|net|live)/|^src/(?:agentUi|persona)/host/|^src/main\\.ts$', pathNot: AGENT_LINK_TYPES },
    },
  ],
  options: {
    doNotFollow: { path: ['node_modules', '^\\.\\./'] },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
    combinedDependencies: true,
    exoticRequireStrings: [],
  },
};
