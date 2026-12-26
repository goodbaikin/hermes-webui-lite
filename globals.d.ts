// Editor checks only (jsconfig.json); nothing loads this file.
// Names that modules read from window without an import.
declare var state: any, storage: any, streamClient: any, connection: any, api: any;
declare var $: any, escapeHtml: any, hideLandingView: any;
declare var marked: any, hljs: any, Terminal: any, FitAddon: any;

// DOM lookups are not narrowed in this code, so allow any property on them.
interface EventTarget { [name: string]: any }
interface Event { detail?: any }
interface Node { contains(other: any): boolean }
