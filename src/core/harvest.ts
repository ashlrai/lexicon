/**
 * Repo harvester: scans a project directory for proper nouns worth adding to
 * the lexicon (package names, dependencies, git authors, README brands, the
 * project directory name) and ranks them by occurrence count.
 *
 * Two rules keep it from proposing names that would damage ordinary dictation,
 * because a harvested term is loaded blind by someone who has not read the
 * repo:
 *
 *   1. External evidence. A name is only proposed when it was seen somewhere
 *      other than a PascalCase symbol in source: a manifest, a README
 *      sentence, a git author, the directory name, a dot-TLD brand. A symbol
 *      that exists only in code is a thing you type, not a thing you say, and
 *      ranking source symbols by frequency is what puts `TextDiff` and
 *      `DispatchQueue` at the top of the list in any real repo. Source still
 *      counts towards a name that has external evidence, and `symbols: true`
 *      brings the uncorroborated ones back for a caller that wants to review
 *      them one by one.
 *   2. No invented word boundaries. See harvestAliases().
 *
 * Synchronous fs is used deliberately: the scan is bounded (5000 files, 512KB
 * each) and a single pass is simpler to reason about than an async walk.
 */
import fs from 'node:fs';
import path from 'node:path';
import { compareText } from './collate.js';
import { STOPLIST } from './stoplist.js';
import { suggestAliases } from './suggest.js';
import type { HarvestCandidate, HarvestOptions, TermCategory, TermSource } from './types.js';
import { isRecord } from '../util/record.js';
import { stripBom } from '../util/text.js';
import { joinGitPath } from '../util/repo-path.js';
import { statIfPresentSync } from '../util/fs.js';
import { findRunnableSync } from '../util/which.js';
import { actionableError } from '../util/errors.js';
import { nodeChildProcess } from '../util/builtins.js';

/** Most files one harvest reads; the rest of a larger tree is not scanned (`HarvestReport.truncated`). */
export const HARVEST_MAX_FILES = 5000;
const MAX_FILES = HARVEST_MAX_FILES;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_EVIDENCE = 5;

const ALWAYS_IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  '.git',
  'vendor',
  'target',
  '.next',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
]);

const READ_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.py', '.go', '.rs', '.java', '.rb', '.swift', '.kt',
  '.cs', '.md', '.json', '.toml', '.mod',
]);

const SOURCE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.py', '.go', '.rs', '.java', '.rb', '.swift', '.kt', '.cs',
]);

const GENERIC_ROOT_NAMES = new Set([
  'src', 'app', 'apps', 'project', 'projects', 'repo', 'repos', 'code', 'dev', 'work', 'workspace',
  'tmp', 'temp', 'test', 'tests', 'home', 'desktop', 'documents', 'downloads', 'main', 'master',
  'lib', 'packages', 'package', 'www', 'web', 'site', 'server', 'client', 'api', 'new', 'old',
]);

/** Identifiers that are too generic to be worth teaching an STT engine. */
const GENERIC_IDENTIFIERS = new Set([
  'String', 'Number', 'Boolean', 'Error', 'Object', 'Array', 'Promise', 'Component', 'Props',
  'State', 'Request', 'Response', 'Map', 'Set', 'Date', 'JSON', 'TypeError', 'RegExp', 'Buffer',
  'Function', 'Symbol', 'Record', 'Partial', 'Required', 'Readonly', 'Pick', 'Omit', 'Exclude',
  'Extract', 'ReturnType', 'NonNullable', 'Parameters', 'InstanceType', 'Awaited', 'Uppercase',
  'Lowercase', 'Capitalize', 'Uncapitalize', 'ThisType', 'ArrayBuffer', 'Uint8Array', 'Int32Array',
  'Float64Array', 'DataView', 'WeakMap', 'WeakSet', 'WeakRef', 'BigInt', 'RangeError',
  'SyntaxError', 'ReferenceError', 'EvalError', 'URIError', 'AggregateError', 'PromiseLike',
  'ArrayLike', 'Iterable', 'Iterator', 'AsyncIterable', 'AsyncIterator', 'Generator',
  'AsyncGenerator', 'IterableIterator', 'AsyncIterableIterator', 'ReadonlyArray', 'ReadonlyMap',
  'ReadonlySet', 'PropertyKey', 'PropertyDescriptor', 'ClassDecorator', 'MethodDecorator',
  'ParameterDecorator', 'PropertyDecorator', 'TemplateStringsArray', 'ImportMeta', 'ErrorOptions',
  'AbortController', 'AbortSignal', 'EventTarget', 'EventEmitter', 'EventListener', 'TextEncoder',
  'TextDecoder', 'URLSearchParams', 'FormData', 'ReadableStream', 'WritableStream',
  'TransformStream', 'MessageChannel', 'MessagePort', 'WebSocket', 'Worker', 'Blob', 'File',
  'FileReader', 'Headers', 'Storage', 'Location', 'History', 'Navigator', 'Document', 'Window',
  'Element', 'Node', 'NodeList', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent',
  'TouchEvent', 'PointerEvent', 'FocusEvent', 'InputEvent', 'DragEvent', 'WheelEvent',
  'ProcessEnv', 'NodeJS', 'Console', 'Process', 'Timeout', 'Immediate', 'Dirent', 'Stats',
  'PathLike', 'Readable', 'Writable', 'Duplex', 'Transform', 'PassThrough', 'ChildProcess',
  'Server', 'Socket', 'IncomingMessage', 'ServerResponse', 'ClientRequest', 'Agent',
  'Exception', 'RuntimeException', 'IllegalArgumentException', 'IllegalStateException',
  'NullPointerException', 'IndexOutOfBoundsException', 'UnsupportedOperationException',
  'BaseException', 'ValueError', 'KeyError', 'TypeVar', 'Optional', 'Union', 'Callable',
  'Sequence', 'Mapping', 'Dict', 'List', 'Tuple', 'Any', 'None', 'True', 'False',
  'ArrayList', 'HashMap', 'HashSet', 'LinkedList', 'TreeMap', 'StringBuilder', 'Integer',
  'Long', 'Double', 'Float', 'Short', 'Byte', 'Character', 'Void', 'Result', 'Option', 'Vec',
  'Box', 'Rc', 'Arc', 'Mutex', 'RwLock', 'Cell', 'RefCell', 'HashMapEntry', 'BTreeMap',
  'BTreeSet', 'VecDeque', 'PhantomData', 'Default', 'Clone', 'Copy', 'Debug', 'Display',
  'Send', 'Sync', 'Sized', 'Drop', 'Iterator', 'IntoIterator', 'FromIterator', 'ToString',
  'From', 'Into', 'TryFrom', 'TryInto', 'AsRef', 'AsMut', 'Deref', 'DerefMut', 'PartialEq',
  'PartialOrd', 'Ord', 'Eq', 'Hash', 'Self', 'Some', 'Ok', 'Err', 'Context', 'Provider',
  'Consumer', 'Fragment', 'Suspense', 'StrictMode', 'Profiler', 'Ref', 'RefObject',
  'MutableRefObject', 'ReactNode', 'ReactElement', 'FC', 'PropsWithChildren', 'CSSProperties',
  'SyntheticEvent', 'ChangeEvent', 'FormEvent', 'ClickEvent', 'Config', 'Options', 'Params',
  'Result', 'Data', 'Item', 'Items', 'Value', 'Values', 'Key', 'Keys', 'Type', 'Types', 'Info',
  'Meta', 'Metadata', 'Base', 'Abstract', 'Interface', 'Impl', 'Util', 'Utils', 'Helper',
  'Helpers', 'Service', 'Services', 'Controller', 'Model', 'View', 'Handler', 'Manager',
  'Factory', 'Builder', 'Client', 'Resolver', 'Middleware', 'Router', 'Route', 'Module',
  'Plugin', 'Test', 'Tests', 'Mock', 'Spec', 'Fixture', 'Setup', 'Teardown', 'Main', 'Index',
  'App', 'Application', 'Program', 'Entry', 'Point', 'Object', 'Instance', 'Callback',
  'Listener', 'Subscriber', 'Publisher', 'Observer', 'Observable', 'Subject', 'Stream',
  'Reader', 'Writer', 'Parser', 'Formatter', 'Serializer', 'Deserializer', 'Validator',
  'Schema', 'Entity', 'Repository', 'Store', 'Cache', 'Queue', 'Stack', 'Tree', 'Graph',
  'Edge', 'Vertex', 'Path', 'Uri', 'Url', 'Http', 'Https', 'Html', 'Css', 'Xml', 'Yaml', 'Csv',
  'Sql', 'Json', 'Text', 'Binary', 'Image', 'Video', 'Audio', 'Color', 'Size', 'Position',
  'Rect', 'Point', 'Vector', 'Matrix', 'Angle', 'Time', 'Duration', 'Timer', 'Clock',
  'Logger', 'Log', 'Level', 'Debug', 'Info', 'Warn', 'Fatal', 'Trace', 'Status', 'Code',
  'Message', 'Payload', 'Body', 'Header', 'Footer', 'Content', 'Section', 'Block', 'Line',
  'Column', 'Row', 'Cell', 'Table', 'Grid', 'Layout', 'Panel', 'Card', 'Modal', 'Dialog',
  'Button', 'Input', 'Form', 'Field', 'Label', 'Select', 'Checkbox', 'Radio', 'Slider',
  'Toggle', 'Switch', 'Menu', 'Nav', 'Sidebar', 'Toolbar', 'Tooltip', 'Popover', 'Dropdown',
  'Tabs', 'Tab', 'Accordion', 'Alert', 'Toast', 'Badge', 'Avatar', 'Icon', 'Spinner',
  'Loader', 'Skeleton', 'Progress', 'Chart', 'Legend', 'Axis', 'Series', 'Tick', 'Marker',
  'Wrapper', 'Container', 'Outer', 'Inner', 'Root', 'Child', 'Parent', 'Sibling', 'Leaf',
  'Token', 'Tokens', 'Session', 'User', 'Users', 'Account', 'Profile', 'Settings', 'Preferences',
  'Permission', 'Permissions', 'Role', 'Roles', 'Group', 'Groups', 'Team', 'Teams', 'Member',
  'Members', 'Owner', 'Admin', 'Guest', 'Anonymous', 'Public', 'Private', 'Protected',
  'Internal', 'External', 'Local', 'Remote', 'Global', 'Scope', 'Namespace', 'Package',
  'Version', 'Release', 'Build', 'Deploy', 'Env', 'Environment', 'Development', 'Production',
  'Staging', 'Testing', 'Enum', 'Struct', 'Class', 'Trait', 'Protocol', 'Extension',
  'Delegate', 'DataSource', 'ViewController', 'ViewModel', 'UIView', 'UIViewController',
  'UILabel', 'UIButton', 'UIImage', 'UIColor', 'NSObject', 'NSString', 'NSArray',
  'NSDictionary', 'CGFloat', 'CGRect', 'CGPoint', 'CGSize', 'IBOutlet', 'IBAction',
  'TODO', 'FIXME', 'NOTE', 'HACK', 'XXX',
]);

/**
 * Prefix families that are nearly always framework/platform names rather than
 * something the user invented (React*, Http*, Json*, HTML*).
 */
const GENERIC_PREFIXES = ['React', 'Http', 'Json', 'HTML', 'Html', 'SVG', 'Svg', 'DOM', 'CSS', 'URL', 'XML', 'Xml'];

/**
 * Capitalized English / doc words that appear in READMEs and must not be
 * mistaken for brands.
 */
/**
 * The most candidates `harvestRepo` callers may ask for: the cap `lexicon
 * harvest --limit` and MCP `harvest_repo` take. A repo's speakable names run
 * to dozens; a limit past this only makes the reply longer.
 */
export { HARVEST_MAX_LIMIT } from './caps.js';

export const HARVEST_STOPLIST: ReadonlySet<string> = new Set([
  // articles, pronouns, determiners, conjunctions
  'The', 'This', 'That', 'These', 'Those', 'There', 'Here', 'They', 'Them', 'Their', 'Then',
  'Than', 'Thus', 'What', 'When', 'Where', 'Which', 'While', 'Whom', 'Whose', 'With', 'Without',
  'Within', 'Your', 'Yours', 'Ours', 'Some', 'Such', 'Same', 'Each', 'Every', 'Either', 'Neither',
  'Both', 'Also', 'Only', 'Just', 'Even', 'Ever', 'Never', 'Always', 'Often', 'Once', 'Again',
  'Still', 'Already', 'Almost', 'Although', 'Because', 'Before', 'After', 'Since', 'Until',
  'Unless', 'Whether', 'Though', 'However', 'Therefore', 'Otherwise', 'Instead', 'Please',
  'Thanks', 'Thank', 'Welcome', 'Hello', 'About', 'Above', 'Below', 'Under', 'Over', 'Into',
  'Onto', 'From', 'Through', 'Between', 'Among', 'Around', 'Across', 'Along', 'Against',
  'Toward', 'Towards', 'Upon', 'Down', 'Back', 'Away', 'Very', 'Much', 'More', 'Most', 'Many',
  'Less', 'Least', 'Other', 'Another', 'Others', 'Else', 'Next', 'Last', 'First', 'Second',
  'Third', 'Final', 'Finally', 'Then', 'Now', 'Today', 'Soon', 'Later', 'Earlier', 'Recently',
  'Currently', 'Yes', 'None', 'Nothing', 'Something', 'Anything', 'Everything', 'Someone',
  'Anyone', 'Everyone', 'Nobody', 'Does', 'Do', 'Did', 'Done', 'Doing', 'Have', 'Has', 'Had',
  'Having', 'Will', 'Would', 'Should', 'Could', 'Must', 'Might', 'May', 'Can', 'Cannot', 'Shall',
  'Make', 'Makes', 'Made', 'Making', 'Take', 'Takes', 'Took', 'Taking', 'Give', 'Gives', 'Gave',
  'Given', 'Need', 'Needs', 'Needed', 'Want', 'Wants', 'Wanted', 'Know', 'Known', 'Knows', 'See',
  'Sees', 'Seen', 'Look', 'Looks', 'Looking', 'Find', 'Finds', 'Found', 'Keep', 'Keeps', 'Kept',
  'Let', 'Lets', 'Like', 'Likes', 'Think', 'Thinks', 'Thought', 'Feel', 'Feels', 'Felt', 'Come',
  'Comes', 'Came', 'Coming', 'Goes', 'Going', 'Gone', 'Went', 'Say', 'Says', 'Said', 'Tell',
  'Tells', 'Told', 'Ask', 'Asks', 'Asked', 'Try', 'Tries', 'Tried', 'Call', 'Calls', 'Called',
  'Work', 'Works', 'Worked', 'Working', 'Turn', 'Turns', 'Show', 'Shows', 'Shown', 'Read',
  'Reads', 'Write', 'Writes', 'Written', 'Open', 'Opens', 'Close', 'Closes', 'Closed',
  'Start', 'Starts', 'Started', 'Starting', 'Stop', 'Stops', 'Stopped', 'Getting', 'Get',
  'Gets', 'Got', 'Put', 'Puts', 'Set', 'Sets', 'Setting', 'Settings', 'Add', 'Adds', 'Added',
  'Adding', 'Remove', 'Removes', 'Removed', 'Removing', 'Delete', 'Deletes', 'Deleted',
  'Update', 'Updates', 'Updated', 'Updating', 'Create', 'Creates', 'Created', 'Creating',
  'Build', 'Builds', 'Building', 'Built', 'Run', 'Runs', 'Running', 'Ran', 'Test', 'Tests',
  'Testing', 'Tested', 'Check', 'Checks', 'Checked', 'Checking', 'Change', 'Changes', 'Changed',
  'Changelog', 'Configure', 'Configuration', 'Config', 'Configs', 'Setup', 'Install',
  'Installation', 'Installing', 'Installed', 'Uninstall', 'Usage', 'Use', 'Uses', 'Used',
  'Using', 'User', 'Users', 'Example', 'Examples', 'Note', 'Notes', 'Todo', 'Todos', 'Readme',
  'License', 'Licence', 'Licensed', 'Copyright', 'Contributing', 'Contributors', 'Contribute',
  'Contribution', 'Contributions', 'Author', 'Authors', 'Maintainer', 'Maintainers', 'Credits',
  'Acknowledgements', 'Acknowledgments', 'Thanks', 'Overview', 'Introduction', 'Intro',
  'Background', 'Motivation', 'Features', 'Feature', 'Requirements', 'Requirement',
  'Prerequisites', 'Prerequisite', 'Dependencies', 'Dependency', 'Quick', 'Quickstart',
  'Guide', 'Guides', 'Tutorial', 'Tutorials', 'Documentation', 'Docs', 'Doc', 'Reference',
  'References', 'Roadmap', 'Status', 'Support', 'Supported', 'Supports', 'Options', 'Option',
  'Arguments', 'Argument', 'Parameters', 'Parameter', 'Returns', 'Return', 'Result', 'Results',
  'Output', 'Outputs', 'Input', 'Inputs', 'Command', 'Commands', 'Flag', 'Flags', 'Default',
  'Defaults', 'Advanced', 'Basic', 'Basics', 'Simple', 'Custom', 'Manual', 'Automatic',
  'Optional', 'Required', 'Recommended', 'Deprecated', 'Experimental', 'Stable', 'Beta',
  'Alpha', 'Preview', 'Release', 'Releases', 'Version', 'Versions', 'Versioning', 'Latest',
  'Current', 'Previous', 'Upgrade', 'Upgrading', 'Migration', 'Migrating', 'Migrate',
  'Breaking', 'Fixed', 'Fixes', 'Fix', 'Bug', 'Bugs', 'Issue', 'Issues', 'Pull', 'Request',
  'Requests', 'Merge', 'Commit', 'Commits', 'Branch', 'Branches', 'Fork', 'Clone', 'Push',
  'Repository', 'Repo', 'Project', 'Projects', 'Package', 'Packages', 'Module', 'Modules',
  'Library', 'Libraries', 'Framework', 'Frameworks', 'Tool', 'Tools', 'Toolkit', 'Plugin',
  'Plugins', 'Extension', 'Extensions', 'Script', 'Scripts', 'File', 'Files', 'Folder',
  'Folders', 'Directory', 'Directories', 'Path', 'Paths', 'Source', 'Sources', 'Code',
  'Server', 'Servers', 'Client', 'Clients', 'Service', 'Services', 'Development', 'Develop',
  'Developer', 'Developers', 'Production', 'Environment', 'Environments', 'Local', 'Remote',
  'Global', 'Public', 'Private', 'Security', 'Secure', 'Performance', 'Fast', 'Faster',
  'Simple', 'Simply', 'Easy', 'Easily', 'Powerful', 'Lightweight', 'Modern', 'Minimal',
  'Free', 'Open', 'Community', 'Team', 'Company', 'Home', 'Page', 'Pages', 'Website', 'Site',
  'Link', 'Links', 'Image', 'Images', 'Screenshot', 'Screenshots', 'Demo', 'Demos', 'Live',
  'Table', 'Contents', 'Content', 'Section', 'Sections', 'Chapter', 'Part', 'Step', 'Steps',
  'Warning', 'Caution', 'Important', 'Tip', 'Tips', 'Trick', 'Tricks', 'Hint', 'Hints',
  'Info', 'Information', 'Details', 'Detail', 'Summary', 'Description', 'Purpose', 'Goal',
  'Goals', 'Why', 'How', 'Who', 'Yes', 'No', 'Not', 'And', 'But', 'For', 'Nor', 'Yet', 'So',
  'If', 'Or', 'As', 'At', 'By', 'In', 'Of', 'On', 'To', 'Up', 'Is', 'It', 'Its', 'Be', 'Been',
  'Being', 'Are', 'Was', 'Were', 'Am', 'An', 'A', 'I', 'We', 'You', 'He', 'She', 'Me', 'Him',
  'Her', 'Us', 'My', 'Our', 'His', 'Hers', 'Mine', 'All', 'Any', 'Few', 'Several', 'One',
  'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Zero', 'Hundred',
  'Thousand', 'Million', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday',
  'Sunday', 'January', 'February', 'March', 'April', 'June', 'July', 'August', 'September',
  'October', 'November', 'December', 'English', 'True', 'False', 'Null', 'Undefined', 'Nil',
  'Error', 'Errors', 'Exception', 'Exceptions', 'Debug', 'Debugging', 'Logging', 'Logs',
  'Log', 'Verbose', 'Silent', 'Quiet', 'Help', 'Helper', 'Helpers', 'Utility', 'Utilities',
  'Data', 'Database', 'Databases', 'Model', 'Models', 'Schema', 'Schemas', 'Type', 'Types',
  'Interface', 'Interfaces', 'Class', 'Classes', 'Function', 'Functions', 'Method', 'Methods',
  'Property', 'Properties', 'Object', 'Objects', 'Array', 'Arrays', 'String', 'Strings',
  'Number', 'Numbers', 'Boolean', 'Booleans', 'Value', 'Values', 'Key', 'Keys', 'Name',
  'Names', 'Id', 'Ids', 'Index', 'Indices', 'List', 'Lists', 'Map', 'Maps', 'Item', 'Items',
  'Element', 'Elements', 'Node', 'Nodes', 'Tree', 'Graph', 'Event', 'Events', 'Handler',
  'Handlers', 'Hook', 'Hooks', 'Context', 'Store', 'Action', 'Actions', 'Reducer', 'State',
  'Component', 'Components', 'Render', 'Rendering', 'Style', 'Styles', 'Theme', 'Themes',
  'Layout', 'Design', 'Icon', 'Icons', 'Font', 'Fonts', 'Color', 'Colors', 'Dark', 'Light',
  'Mode', 'Modes', 'Window', 'Windows', 'Mac', 'Linux', 'Unix', 'Browser', 'Browsers',
  'Mobile', 'Desktop', 'Web', 'Native', 'Cloud', 'Edge', 'Network', 'Networks', 'Internet',
  'Online', 'Offline', 'Sync', 'Async', 'Await', 'Promise', 'Promises', 'Stream', 'Streams',
  'Buffer', 'Buffers', 'Memory', 'Disk', 'Cache', 'Caching', 'Speed', 'Size', 'Limit',
  'Limits', 'Rate', 'Rates', 'Count', 'Counts', 'Total', 'Totals', 'Average', 'Maximum',
  'Minimum', 'Max', 'Min', 'Range', 'Ranges', 'Level', 'Levels', 'Priority', 'Order',
  'Sort', 'Sorted', 'Filter', 'Filtered', 'Search', 'Searching', 'Match', 'Matches', 'Matching',
  'Replace', 'Replaces', 'Replacement', 'Replacements', 'Pattern', 'Patterns', 'Regex',
  'Format', 'Formats', 'Formatting', 'Parse', 'Parser', 'Parsing', 'Export', 'Exports',
  'Import', 'Imports', 'Load', 'Loads', 'Loading', 'Save', 'Saves', 'Saving', 'Print',
  'Prints', 'Display', 'Displays', 'Enable', 'Enabled', 'Disable', 'Disabled', 'Allow',
  'Allowed', 'Deny', 'Denied', 'Accept', 'Accepted', 'Reject', 'Rejected', 'Confirm',
  'Cancel', 'Continue', 'Skip', 'Retry', 'Refresh', 'Reload', 'Reset', 'Restore', 'Clear',
  'Clean', 'Cleanup', 'Voice', 'Speech', 'Text', 'Audio', 'Video', 'Word', 'Words',
  'Sentence', 'Sentences', 'Line', 'Lines', 'Paragraph', 'Language', 'Languages',
]);

interface Bucket {
  canonical: string;
  category: TermCategory;
  source: TermSource;
  evidence: string[];
  count: number;
  /** Bypass minCount (project name, git authors, dot-TLD brands). */
  alwaysInclude: boolean;
  /**
   * Seen somewhere other than a PascalCase symbol in source: a manifest, a
   * README sentence, a git author, the directory name, a dot-TLD brand.
   * Without this the name is a code symbol and is not proposed.
   */
  external: boolean;
}

interface WalkResult {
  files: string[];
  truncated: boolean;
}

/** What a harvest found, beyond its candidates: why there may be few or none. */
export interface HarvestReport {
  candidates: HarvestCandidate[];
  /** True when the scan stopped at HARVEST_MAX_FILES files, so names in the rest of the tree were not seen. */
  truncated: boolean;
  /** Files the scan read (manifests, READMEs, source). */
  filesScanned: number;
  /** Names seen fewer than `minCount` times in file text, so not proposed. */
  belowMinCount: number;
  /** Names seen only as a PascalCase symbol in source, so not proposed without `symbols`. */
  symbolsOnly: number;
  /** Source marker occurrences, in scan order, when `markerLimit` is supplied. */
  markers?: { marker: string; file: string; line: number }[];
}

export interface HarvestReportOptions extends HarvestOptions {
  /** Maximum source marker occurrences to report. Omit to skip marker scanning. */
  markerLimit?: number;
}

/** `harvestReport(root, opts).candidates`. */
export async function harvestRepo(root: string, opts: HarvestOptions = {}): Promise<HarvestCandidate[]> {
  return (await harvestReport(root, opts)).candidates;
}

/**
 * `harvestRepo` with what the scan saw: whether it stopped at
 * HARVEST_MAX_FILES files (`truncated`, which was never reported, so a large
 * monorepo looked fully scanned), how many files it read, and how many names
 * it left out for `minCount` or for being only a code symbol.
 */
export async function harvestReport(root: string, opts: HarvestReportOptions = {}): Promise<HarvestReport> {
  const absRoot = path.resolve(root);
  const stat = statIfPresentSync(absRoot);
  if (!stat || !stat.isDirectory()) {
    throw actionableError(`not a directory: ${absRoot}`, 'pass an existing folder to scan (lexicon harvest . scans the current one), or check the spelling of the path');
  }

  const ignore = new Set<string>([...ALWAYS_IGNORED_DIRS, ...(opts.ignore ?? [])]);
  const wantGit = opts.git !== false;
  const wantPackages = opts.packages !== false;
  const wantIdentifiers = opts.identifiers !== false;
  const wantSymbols = opts.symbols === true;
  const minCount = opts.minCount ?? 2;
  const limit = opts.limit ?? 50;
  const markers: NonNullable<HarvestReport['markers']> | undefined =
    opts.markerLimit === undefined ? undefined : [];
  const requestedMarkerLimit = opts.markerLimit ?? 0;
  const markerLimit = Number.isFinite(requestedMarkerLimit) ? Math.floor(requestedMarkerLimit) : 0;

  const buckets = new Map<string, Bucket>();
  const bump = (
    canonical: string,
    category: TermCategory,
    source: TermSource,
    evidence: string,
    count = 1,
    alwaysInclude = false,
    external = true,
  ): void => {
    const name = canonical.trim();
    if (!name) return;
    const key = name.toLowerCase();
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { canonical: name, category, source, evidence: [], count: 0, alwaysInclude: false, external: false };
      buckets.set(key, bucket);
    } else if (categoryRank(category) < categoryRank(bucket.category)) {
      // A more specific classification (brand/product/person) beats 'identifier'.
      bucket.category = category;
      bucket.source = source;
    }
    bucket.count += count;
    bucket.alwaysInclude ||= alwaysInclude;
    bucket.external ||= external;
    if (bucket.evidence.length < MAX_EVIDENCE && !bucket.evidence.includes(evidence)) {
      bucket.evidence.push(evidence);
    }
  };

  // 4. project directory name
  const rootName = path.basename(absRoot);
  // At least three letters: a scratch checkout named `w` or `x2` is not a name anyone dictates.
  if (
    rootName &&
    !GENERIC_ROOT_NAMES.has(rootName.toLowerCase()) &&
    /^[A-Za-z]/.test(rootName) &&
    (rootName.match(/\p{L}/gu) ?? []).length >= 3
  ) {
    bump(rootName, 'product', 'harvest:repo', 'directory name', 1, true);
  }

  // 3. git authors
  if (wantGit) {
    for (const author of gitAuthors(absRoot)) {
      bump(author, 'person', 'harvest:git', 'git log', 1, true);
    }
  }

  const { files, truncated } = gitFiles(absRoot, ignore) ?? walk(absRoot, ignore);

  for (const file of files) {
    const rel = path.relative(absRoot, file) || path.basename(file);
    const base = path.basename(file);
    const ext = path.extname(file).toLowerCase();

    // 1. manifests
    if (wantPackages) {
      if (base === 'package.json') {
        harvestPackageJson(file, rel, bump);
        continue;
      }
      if (base === 'pyproject.toml') {
        harvestPyproject(file, rel, bump);
        continue;
      }
      if (base === 'Cargo.toml') {
        harvestCargo(file, rel, bump);
        continue;
      }
      if (base === 'go.mod') {
        harvestGoMod(file, rel, bump);
        continue;
      }
    }

    if (ext === '.json' || ext === '.toml' || ext === '.mod') continue;

    const text = readText(file);
    if (text === undefined) continue;

    if (markers && markers.length < markerLimit && SOURCE_EXTENSIONS.has(ext)) {
      const lines = text.split(/\r\n|\n|\r/);
      for (let i = 0; i < lines.length && markers.length < markerLimit; i++) {
        for (const match of lines[i].matchAll(/\b(?:TODO|FIXME|NOTE|HACK|XXX)\b/g)) {
          markers.push({ marker: match[0], file: rel, line: i + 1 });
          if (markers.length === markerLimit) break;
        }
      }
    }

    // 5b. dot-TLD brands anywhere in md / source
    if (ext === '.md' || SOURCE_EXTENSIONS.has(ext)) {
      for (const [brand, n] of countDotTldBrands(text)) {
        bump(brand, 'brand', 'harvest:repo', rel, n, true);
      }
    }

    // 5a. README proper nouns
    if (ext === '.md' && /^readme/i.test(base)) {
      for (const [word, n] of readmeProperNouns(text)) {
        bump(word, 'brand', 'harvest:repo', rel, n);
      }
      continue;
    }

    // 2. PascalCase identifiers
    if (wantIdentifiers && SOURCE_EXTENSIONS.has(ext)) {
      for (const [ident, n] of pascalCaseIdentifiers(text)) {
        bump(ident, 'identifier', 'harvest:repo', rel, n, false, false);
      }
    }
  }

  const candidates: HarvestCandidate[] = [];
  let belowMinCount = 0;
  let symbolsOnly = 0;
  for (const bucket of buckets.values()) {
    if (!bucket.external && !wantSymbols) {
      symbolsOnly += 1;
      continue;
    }
    if (!bucket.alwaysInclude && bucket.count < minCount) {
      belowMinCount += 1;
      continue;
    }
    candidates.push({
      canonical: bucket.canonical,
      category: bucket.category,
      source: bucket.source,
      evidence: bucket.evidence,
      count: bucket.count,
      suggestedAliases: harvestAliases(bucket.canonical, bucket.category),
    });
  }

  candidates.sort((a, b) => b.count - a.count || compareText(a.canonical, b.canonical));
  return {
    candidates: candidates.slice(0, Math.max(0, limit)), truncated, filesScanned: files.length, belowMinCount, symbolsOnly,
    ...(markers === undefined ? {} : { markers }),
  };
}

/**
 * The sentence a harvest that stopped at HARVEST_MAX_FILES gives (`lexicon
 * harvest`, MCP `harvest_repo`): the rest of the tree was not scanned, and
 * how to scan it. Unsanitized.
 */
export function harvestTruncatedNote(root: string): string {
  return `The scan stopped after the first ${HARVEST_MAX_FILES} files under ${root}, so names in the rest of it were not seen; harvest a subdirectory to scan that part in full.`;
}

// ---------------------------------------------------------------------------
// Walking
// ---------------------------------------------------------------------------

function walk(root: string, ignore: Set<string>): WalkResult {
  const files: string[] = [];
  const stack: string[] = [root];
  let truncated = false;
  while (!truncated) {
    const dir = stack.pop();
    if (dir === undefined) break;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    // Deterministic order so counts/evidence are stable across runs.
    entries.sort((a, b) => compareText(a.name, b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (ignore.has(entry.name)) continue;
        stack.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!READ_EXTENSIONS.has(ext)) continue;
      files.push(full);
      if (files.length >= MAX_FILES) {
        truncated = true;
        break;
      }
    }
  }
  return { files, truncated };
}

/**
 * The files git would show for `root`: tracked ones plus untracked ones that
 * no .gitignore (the repo's, a nested one, `.git/info/exclude` or the user's
 * global excludes) leaves out, under the same filters as walk(). The walk only
 * knew a fixed list of directories, so a repo's ignored build output (`out/`,
 * `.turbo/`, a generated client) was scanned and its names proposed.
 * Undefined, so the caller walks, when `root` is not in a git work tree, git
 * is missing or slow, or git lists nothing (a directory the enclosing repo
 * ignores, which the user still asked to scan).
 */
/** `git.exe` when PATHEXT would otherwise hand us `git.cmd`, else the name `git`. */
function gitCommand(): string {
  return findRunnableSync('git') ?? 'git';
}

function gitFiles(root: string, ignore: Set<string>): WalkResult | undefined {
  let out: string;
  try {
    out = nodeChildProcess().execFileSync(gitCommand(), ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return undefined;
  }
  // A tracked file deleted from the work tree, or listed twice by
  // --cached --others while it is being added, is skipped below.
  const rels = [...new Set(out.split('\0').filter((r) => r !== ''))].sort(compareText);
  if (rels.length === 0) return undefined;
  const files: string[] = [];
  for (const rel of rels) {
    // git prints `/` even on Windows. joinGitPath uses path.win32 there.
    const parts = rel.split(/[/\\]/).filter((part) => part !== '');
    if (parts.slice(0, -1).some((dir) => ignore.has(dir))) continue;
    if (!READ_EXTENSIONS.has(path.extname(rel).toLowerCase())) continue;
    const full = joinGitPath(root, rel);
    // As the walk: regular files only, never a symlink out of the repo.
    let st: fs.Stats;
    try {
      st = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    files.push(full);
    if (files.length >= MAX_FILES) return { files, truncated: true };
  }
  return { files, truncated: false };
}

function readText(file: string): string | undefined {
  try {
    const stat = fs.statSync(file);
    if (stat.size > MAX_FILE_BYTES) return undefined;
    // A UTF-8 BOM (Windows editors write one) is not text: JSON.parse refuses
    // it, so a package.json with one gave no name and no dependencies.
    return stripBom(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}


// ---------------------------------------------------------------------------
// Manifests
// ---------------------------------------------------------------------------

type Bump = (
  canonical: string,
  category: TermCategory,
  source: TermSource,
  evidence: string,
  count?: number,
  alwaysInclude?: boolean,
) => void;

/** Dependency names too generic to be worth a lexicon entry. */
const GENERIC_DEP_WORDS = new Set([
  'sdk', 'core', 'cli', 'api', 'app', 'lib', 'util', 'utils', 'types', 'test', 'tests',
  'react', 'node', 'client', 'server', 'common', 'shared', 'base', 'config', 'tools', 'plugin',
  'plugins', 'helpers', 'helper', 'main', 'index', 'data', 'json', 'yaml', 'xml', 'csv', 'http',
  'https', 'path', 'file', 'files', 'time', 'date', 'debug', 'log', 'logger', 'logging', 'error',
  'errors', 'event', 'events', 'stream', 'streams', 'buffer', 'process', 'crypto', 'string',
  'strings', 'number', 'numbers', 'object', 'array', 'promise', 'async', 'sync', 'request',
  'response', 'fetch', 'router', 'route', 'routes', 'model', 'models', 'view', 'views',
  'controller', 'controllers', 'schema', 'validate', 'validation', 'validator', 'parser',
  'parse', 'format', 'formatter', 'build', 'bundle', 'compile', 'compiler', 'loader', 'loaders',
  'style', 'styles', 'theme', 'themes', 'icon', 'icons', 'image', 'images', 'font', 'fonts',
  'color', 'colors', 'form', 'forms', 'table', 'tables', 'list', 'lists', 'tree', 'graph',
  'chart', 'charts', 'store', 'cache', 'queue', 'worker', 'workers', 'task', 'tasks', 'job',
  'jobs', 'cron', 'timer', 'clock', 'uuid', 'hash', 'random', 'math', 'stats', 'metrics',
  'monitor', 'health', 'auth', 'session', 'user', 'users', 'admin', 'mail', 'email', 'sms',
  'push', 'notify', 'notification', 'notifications', 'search', 'filter', 'sort', 'match',
  'replace', 'regex', 'glob', 'watch', 'watcher', 'reload', 'dev', 'prod', 'env', 'dotenv',
  'typescript', 'javascript', 'python', 'java', 'ruby', 'rust', 'swift', 'kotlin', 'golang',
  'lint', 'linter', 'prettier', 'format', 'semver', 'chalk', 'commander', 'yargs', 'minimist',
  'express', 'lodash', 'underscore', 'moment', 'dayjs', 'axios', 'jest', 'mocha', 'chai',
  'sinon', 'vitest', 'eslint', 'tslint', 'babel', 'webpack', 'rollup', 'vite', 'esbuild',
  'terser', 'uglify', 'postcss', 'sass', 'less', 'stylus', 'tailwind', 'bootstrap',
  'requests', 'pytest', 'numpy', 'pandas', 'flask', 'django', 'serde', 'tokio', 'anyhow',
  'thiserror', 'clap', 'regex', 'rand', 'chrono', 'reqwest', 'hyper', 'tower', 'tracing',
]);

function harvestDependencyName(dep: string, evidence: string, bump: Bump): void {
  // "@modelcontextprotocol/sdk" -> bare name "sdk" (skipped, generic); scope kept in evidence.
  let bare = dep;
  let scope: string | undefined;
  const m = /^@([^/]+)\/(.+)$/.exec(dep);
  if (m) {
    scope = m[1];
    bare = m[2];
  }
  const ev = scope ? `${evidence} (@${scope}/${bare})` : evidence;
  for (const part of [bare, scope]) {
    if (!part) continue;
    if (part.length < 4) continue;
    if (GENERIC_DEP_WORDS.has(part.toLowerCase())) continue;
    if (HARVEST_STOPLIST.has(capitalize(part))) continue;
    if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(part)) continue;
    bump(part, 'identifier', 'harvest:package', ev, 1);
  }
}

/**
 * The project's own name from a manifest (package.json, pyproject.toml,
 * Cargo.toml, go.mod) as an always-included product, unless it is a generic
 * word: a project literally named "server", "app" or "cli" is not a proper
 * noun, and seeding the lexicon with it would make its suggested aliases
 * misfire on ordinary prose. Any other name is kept as written, even a
 * marker-shaped one (a crate really named TODO is the user's own name).
 */
function bumpProjectName(name: string, evidence: string, bump: Bump): void {
  if (!GENERIC_DEP_WORDS.has(name.toLowerCase())) bump(name, 'product', 'harvest:package', evidence, 1, true);
}

function harvestPackageJson(file: string, rel: string, bump: Bump): void {
  const text = readText(file);
  if (text === undefined) return;
  let pkg: unknown;
  try {
    pkg = JSON.parse(text);
  } catch {
    return;
  }
  if (!isRecord(pkg)) return;
  if (typeof pkg.name === 'string' && pkg.name.trim()) {
    const m = /^@([^/]+)\/(.+)$/.exec(pkg.name);
    const bare = m ? m[2] : pkg.name;
    // npm names are lowercase by convention, so one with no lowercase letter
    // at all is a scaffold's unfilled placeholder ("__PROJECT_NAME__"); a
    // short or stoplisted name is not a proper noun either.
    const placeholder = bare.length < 4 || !/[a-z]/.test(bare) || HARVEST_STOPLIST.has(capitalize(bare));
    if (!placeholder) bumpProjectName(bare, `${rel}#name`, bump);
    if (m && m[1].length >= 4 && !GENERIC_DEP_WORDS.has(m[1].toLowerCase())) {
      bump(m[1], 'brand', 'harvest:package', `${rel}#name (@${m[1]}/${bare})`, 1, true);
    }
  }
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const deps = pkg[field];
    if (!isRecord(deps)) continue;
    for (const dep of Object.keys(deps)) harvestDependencyName(dep, `${rel}#${field}`, bump);
  }
}

function harvestPyproject(file: string, rel: string, bump: Bump): void {
  const text = readText(file);
  if (text === undefined) return;
  const sections = tomlSections(text);
  const project = sections.get('project') ?? sections.get('tool.poetry') ?? '';
  const name = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(project);
  if (name) bumpProjectName(name[1], `${rel}#project.name`, bump);
  const depsList = /^[ \t]*dependencies[ \t]*=[ \t]*\[/m.exec(project);
  if (depsList) {
    // Consume complete strings and comments. The first unquoted ] ends the list.
    const item = /[\s,]+|#[^\r\n]*|"(?:[^"\\]|\\[\s\S])*"|'[^']*'/y;
    item.lastIndex = depsList.index + depsList[0].length;
    for (let match = item.exec(project); match; match = item.exec(project)) {
      const dep = /^["']\s*([A-Za-z0-9_.-]+)/.exec(match[0]);
      if (dep) harvestDependencyName(dep[1], `${rel}#project.dependencies`, bump);
    }
  }
  const poetryDeps = sections.get('tool.poetry.dependencies');
  if (poetryDeps) {
    for (const m of poetryDeps.matchAll(/^\s*([A-Za-z0-9_.-]+)\s*=/gm)) {
      if (m[1].toLowerCase() === 'python') continue;
      harvestDependencyName(m[1], `${rel}#tool.poetry.dependencies`, bump);
    }
  }
}

function harvestCargo(file: string, rel: string, bump: Bump): void {
  const text = readText(file);
  if (text === undefined) return;
  const sections = tomlSections(text);
  const pkg = sections.get('package') ?? '';
  const name = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(pkg);
  if (name) bumpProjectName(name[1], `${rel}#package.name`, bump);
  // Every table cargo reads dependencies from: the three plain ones, a
  // workspace's (`[workspace.dependencies]`), a platform's
  // (`[target.'cfg(unix)'.dependencies]`), and one dependency written as its
  // own table (`[dependencies.reqwest]`), where the name is in the header.
  for (const [key, block] of sections) {
    const table = /^((?:.+\.)?(?:dev-|build-)?dependencies)(?:\.([A-Za-z0-9_-]+))?$/.exec(key);
    if (!table) continue;
    const evidence = `${rel}#${table[1]}`;
    if (table[2] !== undefined) {
      harvestDependencyName(table[2], evidence, bump);
      continue;
    }
    for (const m of block.matchAll(/^\s*([A-Za-z0-9_-]+)\s*=/gm)) {
      harvestDependencyName(m[1], evidence, bump);
    }
  }
}

function harvestGoMod(file: string, rel: string, bump: Bump): void {
  const text = readText(file);
  if (text === undefined) return;
  const mod = /^module\s+(\S+)/m.exec(text);
  if (mod) {
    const last = mod[1].split('/').pop() ?? mod[1];
    // Strip a major-version suffix like "/v2".
    const name = /^v\d+$/.test(last) ? (mod[1].split('/').slice(-2, -1)[0] ?? last) : last;
    bumpProjectName(name, `${rel}#module`, bump);
  }
  const requireBlocks = [...text.matchAll(/require\s*\(([\s\S]*?)\)/g)].map((m) => m[1]);
  const singles = [...text.matchAll(/^require\s+(\S+)\s+\S+/gm)].map((m) => m[1]);
  const modulePaths = [
    ...requireBlocks.flatMap((b) => [...b.matchAll(/^\s*(\S+)\s+\S+/gm)].map((m) => m[1])),
    ...singles,
  ];
  for (const mp of modulePaths) {
    const segs = mp.split('/').filter((s) => !/^v\d+$/.test(s));
    const last = segs[segs.length - 1];
    if (last) harvestDependencyName(last, `${rel}#require`, bump);
  }
}

/** Minimal TOML sectioning: header -> raw body text. Enough for name/deps extraction. */
function tomlSections(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let current = '';
  let buf: string[] = [];
  const flush = (): void => {
    if (current) out.set(current, (out.get(current) ?? '') + buf.join('\n') + '\n');
    buf = [];
  };
  for (const line of text.split(/\r?\n/)) {
    // `[[bin]]` (an array of tables) and `[deps] # note` are headers too: read
    // as body lines, the keys under them were listed as the previous
    // section's, so a Cargo `[[bin]]` after `[dependencies]` made `bench`
    // and `doctest` dependency names.
    const header = /^\s*\[\[([^\]]+)\]\]\s*(?:#.*)?$/.exec(line) ?? /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (header) {
      flush();
      current = header[1].trim();
      continue;
    }
    buf.push(line);
  }
  flush();
  return out;
}

// ---------------------------------------------------------------------------
// Source identifiers
// ---------------------------------------------------------------------------

/** PascalCase with at least two humps: Upper+lower..., Upper+... (e.g. LexiconStore, OpenClaw). */
const PASCAL_RE = /\b[A-Z][a-z0-9]+[A-Z][a-zA-Z0-9]*\b/g;

/** Something like "Ashlr.AI", "Foo.io", "Next.js": a name with a dot-TLD tail. */
const DOT_TLD_RE = /\b[A-Z][A-Za-z0-9]{1,}\.(?:AI|ai|io|IO|com|dev|app|sh|co|js|ts|net|org|xyz|so|gg|fm|tv|me)\b(?![\w/]|\.\w)/g;

function pascalCaseIdentifiers(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of text.matchAll(PASCAL_RE)) {
    const ident = m[0];
    if (ident.length < 5) continue;
    if (humps(ident) < 2) continue;
    if (isGenericIdentifier(ident)) continue;
    out.set(ident, (out.get(ident) ?? 0) + 1);
  }
  return out;
}

function humps(ident: string): number {
  return (ident.match(/[A-Z]/g) ?? []).length;
}

function isGenericIdentifier(ident: string): boolean {
  if (GENERIC_IDENTIFIERS.has(ident)) return true;
  for (const prefix of GENERIC_PREFIXES) {
    if (ident.startsWith(prefix) && ident.length > prefix.length && /[A-Z]/.test(ident[prefix.length])) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// README
// ---------------------------------------------------------------------------

function readmeProperNouns(text: string): Map<string, number> {
  const out = new Map<string, number>();
  // Sentence-initial words are capitalized whatever they are, so they are held
  // back and only counted for a word that also occurs mid-sentence. Without
  // that, "Hetzner keeps the bill low." is worth nothing and a brand named
  // once in prose and once at the start of a sentence misses the threshold.
  const initial = new Map<string, number>();
  // Bold and quoted spans are UI labels ("**Open Anyway**", "Finished"): mark
  // every word in them as emphasised so it is held back like a sentence start.
  const stripped = stripMarkdownNoise(text).replace(
    /(\*\*|__)([^*_\n]+)\1|"([^"\n]{1,80})"/g,
    (_m, _d: string | undefined, bold: string | undefined, quoted: string | undefined) =>
      ` ${(bold ?? quoted ?? '').split(/\s+/).filter(Boolean).map((w) => `*${w}`).join(' ')} `,
  );
  // Table cells start a new "sentence" too: `| Quit |` is a label, not prose.
  const sentences = stripped.split(/(?<=[.!?:])\s+|\n+|\s*\|\s*/);
  for (const sentence of sentences) {
    const tokens = sentence.split(/\s+/).filter(Boolean);
    let first = true;
    for (const raw of tokens) {
      const word = raw.replace(/^[^A-Za-z]+|[^A-Za-z0-9]+$/g, '');
      if (!word) continue; // list bullets, numbers, arrows: the next word still opens the sentence
      const atStart = first;
      first = false;
      // `⌃⌥Space`, `v2Beta`: glued to a symbol or digit, so a key or a token, not a name.
      if (/^[^A-Za-z"'(\[*_]/.test(raw)) continue;
      if (word.length < 4) continue;
      if (!/^[A-Z][a-z]+(?:[A-Z][a-zA-Z]*)?$/.test(word)) continue;
      if (HARVEST_STOPLIST.has(word)) continue;
      if (GENERIC_IDENTIFIERS.has(word)) continue;
      // An everyday English word ("Leader", "Resources", "Growth") capitalised
      // as a heading or label. STT already spells it, and the matcher never
      // case-fixes a stoplist word through its implicit alias, so the term
      // would do nothing but take a slot in the candidate list. Inner capitals
      // ("ReAct") make it a name, whatever its lowercase form is.
      if (/^[A-Z][a-z]+$/.test(word) && STOPLIST.has(word.toLowerCase())) continue;
      // **Quit**, _Settings_: emphasised UI labels are capitalised like a sentence start.
      const emphasised = /^[*_]/.test(raw);
      const bucket = atStart || emphasised ? initial : out;
      bucket.set(word, (bucket.get(word) ?? 0) + 1);
    }
  }
  for (const [word, n] of initial) {
    const seen = out.get(word);
    if (seen !== undefined) out.set(word, seen + n);
  }
  return out;
}

/** Remove code fences, inline code, URLs, badges and heading markers before scanning prose. */
function stripMarkdownNoise(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\]\([^)]*\)/g, '] ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/^#+\s*/gm, '');
}

/**
 * DOT_TLD_RE matches, minus file paths. `from './Button.js'` and
 * `src/Toast.js` are module paths, not names anyone says, and in a React
 * repo they otherwise outrank every real brand. A match is a path when the
 * character before it is a path separator, and a build artifact
 * (`index-D2P1AJiD.js`) when it follows `-` or `_`.
 */
function countDotTldBrands(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of text.matchAll(DOT_TLD_RE)) {
    const before = m.index > 0 ? text[m.index - 1] : '';
    if (before === '/' || before === '\\' || before === '-' || before === '_') continue;
    out.set(m[0], (out.get(m[0]) ?? 0) + 1);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Git
// ---------------------------------------------------------------------------

/**
 * Authors of the last 500 commits. At the top of a work tree that is the
 * whole log; below it (`root` a subdirectory of the repo, or a directory in
 * it git does not track at all) only commits that touch `root` (the `-- .`
 * pathspec): the enclosing repo's whole log named people who never touched it.
 */
function gitAuthors(root: string): string[] {
  try {
    const prefix = nodeChildProcess().execFileSync(gitCommand(), ['-C', root, 'rev-parse', '--show-prefix'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
    const scope = prefix === '' ? [] : ['--', '.'];
    const out = nodeChildProcess().execFileSync(gitCommand(), ['-C', root, 'log', '--format=%an', '-n', '500', ...scope], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    const seen = new Set<string>();
    const authors: string[] = [];
    for (const line of out.split(/\r?\n/)) {
      const name = line.trim();
      if (!name) continue;
      // Skip bot-ish and email-only authors.
      if (/\[bot\]$/i.test(name) || /@/.test(name)) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      authors.push(name);
    }
    return authors;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

function categoryRank(category: TermCategory): number {
  switch (category) {
    case 'brand':
      return 0;
    case 'product':
      return 1;
    case 'person':
      return 2;
    case 'acronym':
      return 3;
    case 'place':
      return 4;
    case 'identifier':
      return 5;
    default:
      return 6;
  }
}

function safeSuggest(canonical: string): string[] {
  try {
    const result = suggestAliases(canonical);
    return Array.isArray(result) ? result : [];
  } catch {
    return [];
  }
}

/**
 * The aliases a harvested candidate is allowed to carry.
 *
 * suggestAliases() is right for a name the user typed themselves: asked about
 * "Ashlr.AI" it offers "Ashlr AI", which is exactly what speech-to-text
 * writes. Applied to a name nobody vouched for it is the one thing in the
 * harvest that can make dictation worse than no lexicon at all, because an
 * alias rewrites text the user never meant as a name. The canonical alone is
 * harmless: it only fires when the user really said it.
 *
 * So two limits, and only here (suggest.ts stays as it is for `lexicon add
 * --suggest`, where a human is vouching for the name):
 *
 *   - An identifier gets no aliases. Splitting a code symbol yields ordinary
 *     English: "InlineData" -> "Inline Data", "TimeInterval" -> "Time
 *     Interval", and then "let us set a time interval of five minutes" comes
 *     back with a class name in it.
 *   - Anything else keeps its aliases, but a canonical with no separator of
 *     its own keeps only the single-word ones. "Ashlr.AI" and "pasture-notes"
 *     say where their words break, so "Ashlr AI" and "pasture notes" are the
 *     user's own spelling; "LexiconBar" does not, so "Lexicon Bar" is our
 *     guess, and a wrong guess about a word boundary is what rewrites "the
 *     lexicon bar is a nice place to get a drink".
 */
export function harvestAliases(canonical: string, category: TermCategory): string[] {
  if (category === 'identifier') return [];
  const aliases = safeSuggest(canonical);
  if (/[\s._\-/]/.test(canonical)) return aliases;
  return aliases.filter((alias) => !/\s/.test(alias));
}

function capitalize(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1).toLowerCase() : s;
}

