#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function parseArgs(argv) {
  const opts = {
    configPath: process.env.DUDU_CONFIG || '',
    url: '',
    token: '',
    name: 'Send to dudu',
    out: '',
    mode: 'people-who-know-me',
    open: false,
    unsigned: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      console.log(`Usage: node scripts/build-shortcut.mjs [options]

Options:
  -c, --config <path>   Path to dudu.config.json (default: ./dudu.config.json)
  --url <base_url>      Override dudu API base URL (e.g. http://mac-mini.local:8787)
  --token <api_token>   Override API token
  --name <name>         Shortcut name (default: "Send to dudu")
  --out <path>          Output .shortcut path (default: /tmp/<name>.shortcut)
  --anyone              Sign with "--mode anyone" instead of "people-who-know-me"
  --unsigned            Output unsigned binary plist (skip "shortcuts sign")
  --open                Open the generated .shortcut in Shortcuts.app`);
      process.exit(0);
    } else if ((a === '-c' || a === '--config') && argv[i + 1]) {
      opts.configPath = argv[++i];
    } else if (a === '--url' && argv[i + 1]) {
      opts.url = argv[++i];
    } else if (a === '--token' && argv[i + 1]) {
      opts.token = argv[++i];
    } else if (a === '--name' && argv[i + 1]) {
      opts.name = argv[++i];
    } else if (a === '--out' && argv[i + 1]) {
      opts.out = argv[++i];
    } else if (a === '--anyone') {
      opts.mode = 'anyone';
    } else if (a === '--unsigned') {
      opts.unsigned = true;
    } else if (a === '--open') {
      opts.open = true;
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  return opts;
}

function readConfigDefaults(configPath) {
  const candidate = configPath
    ? path.resolve(configPath)
    : path.resolve(process.cwd(), 'dudu.config.json');

  if (!fs.existsSync(candidate)) {
    if (configPath) {
      throw new Error(`Config file not found: ${candidate}`);
    }
    return { url: 'http://127.0.0.1:8787', token: 'replace-with-strong-api-token' };
  }

  const raw = JSON.parse(fs.readFileSync(candidate, 'utf8'));
  const server = raw.server && typeof raw.server === 'object' ? raw.server : {};
  const host = typeof server.host === 'string' && server.host ? server.host : '127.0.0.1';
  const port = typeof server.port === 'number' ? server.port : 8787;
  const apiUrl =
    typeof server.apiUrl === 'string' && server.apiUrl
      ? server.apiUrl
      : `http://${host}:${port}`;
  const apiToken =
    typeof server.apiToken === 'string' && server.apiToken
      ? server.apiToken
      : 'replace-with-strong-api-token';

  return { url: apiUrl, token: apiToken };
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function toPlistXmlValue(val, indent = '') {
  const next = indent + '  ';
  if (typeof val === 'string') {
    return `${indent}<string>${escapeXml(val)}</string>`;
  }
  if (typeof val === 'boolean') {
    return `${indent}<${val ? 'true' : 'false'}/>`;
  }
  if (typeof val === 'number') {
    return Number.isInteger(val)
      ? `${indent}<integer>${val}</integer>`
      : `${indent}<real>${val}</real>`;
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return `${indent}<array/>`;
    return `${indent}<array>\n${val.map((v) => toPlistXmlValue(v, next)).join('\n')}\n${indent}</array>`;
  }
  if (val && typeof val === 'object') {
    const entries = Object.entries(val);
    if (entries.length === 0) return `${indent}<dict/>`;
    const body = entries
      .map(([k, v]) => `${next}<key>${escapeXml(k)}</key>\n${toPlistXmlValue(v, next)}`)
      .join('\n');
    return `${indent}<dict>\n${body}\n${indent}</dict>`;
  }
  throw new Error(`Unsupported plist value: ${typeof val}`);
}

function textTokenString(str, attachmentsByRange = null) {
  const value = attachmentsByRange ? { attachmentsByRange, string: str } : { string: str };
  return {
    Value: value,
    WFSerializationType: 'WFTextTokenString',
  };
}

function actionOutputAttachment(uuid, name) {
  return {
    Value: {
      OutputName: name,
      OutputUUID: uuid,
      Type: 'ActionOutput',
    },
    WFSerializationType: 'WFTextTokenAttachment',
  };
}

function dictFieldItem(key, valueObj) {
  return {
    WFItemType: 0,
    WFKey: textTokenString(key),
    WFValue: valueObj,
  };
}

function buildWorkflow(endpointUrl, apiToken) {
  const detectUuid = crypto.randomUUID().toUpperCase();
  const firstUrlUuid = crypto.randomUUID().toUpperCase();
  const requestUuid = crypto.randomUUID().toUpperCase();
  const jobIdUuid = crypto.randomUUID().toUpperCase();
  const urlGroupId = crypto.randomUUID().toUpperCase();
  const okGroupId = crypto.randomUUID().toUpperCase();
  const OBJ = '\uFFFC';

  return {
    WFWorkflowClientVersion: '2605.0.5',
    WFWorkflowHasOutputFallback: false,
    WFWorkflowHasShortcutInputVariables: true,
    WFWorkflowIcon: {
      WFWorkflowIconGlyphNumber: 59771,
      WFWorkflowIconStartColor: 4282601983,
    },
    WFWorkflowImportQuestions: [],
    WFWorkflowInputContentItemClasses: [
      'WFURLContentItem',
      'WFStringContentItem',
      'WFSafariWebPageContentItem',
      'WFArticleContentItem',
    ],
    WFWorkflowMinimumClientVersion: 900,
    WFWorkflowMinimumClientVersionString: '900',
    WFWorkflowNoInputBehavior: {
      Name: 'WFWorkflowNoInputBehaviorGetClipboard',
      Parameters: {},
    },
    WFWorkflowTypes: ['ActionExtension'],
    WFWorkflowActions: [
      {
        WFWorkflowActionIdentifier: 'is.workflow.actions.detect.link',
        WFWorkflowActionParameters: {
          UUID: detectUuid,
          WFInput: textTokenString(OBJ, {
            '{0, 1}': { Type: 'ExtensionInput' },
          }),
        },
      },
      {
        WFWorkflowActionIdentifier: 'is.workflow.actions.getitemfromlist',
        WFWorkflowActionParameters: {
          UUID: firstUrlUuid,
          WFInput: actionOutputAttachment(detectUuid, 'URLs'),
          WFItemSpecifier: 'First Item',
        },
      },
      {
        WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
        WFWorkflowActionParameters: {
          GroupingIdentifier: urlGroupId,
          WFCondition: 100,
          WFControlFlowMode: 0,
          WFInput: {
            Type: 'Variable',
            Variable: actionOutputAttachment(firstUrlUuid, 'Item from List'),
          },
        },
      },
      {
        WFWorkflowActionIdentifier: 'is.workflow.actions.downloadurl',
        WFWorkflowActionParameters: {
          ShowHeaders: true,
          UUID: requestUuid,
          WFHTTPBodyType: 'JSON',
          WFHTTPHeaders: {
            Value: {
              WFDictionaryFieldValueItems: [
                dictFieldItem('Authorization', textTokenString(`Bearer ${apiToken}`)),
                dictFieldItem('Content-Type', textTokenString('application/json')),
              ],
            },
            WFSerializationType: 'WFDictionaryFieldValue',
          },
          WFHTTPMethod: 'POST',
          WFJSONValues: {
            Value: {
              WFDictionaryFieldValueItems: [
                dictFieldItem(
                  'url',
                  textTokenString(OBJ, {
                    '{0, 1}': {
                      OutputName: 'Item from List',
                      OutputUUID: firstUrlUuid,
                      Type: 'ActionOutput',
                    },
                  })
                ),
              ],
            },
            WFSerializationType: 'WFDictionaryFieldValue',
          },
          WFURL: endpointUrl,
        },
      },
      {
        WFWorkflowActionIdentifier: 'is.workflow.actions.getvalueforkey',
        WFWorkflowActionParameters: {
          UUID: jobIdUuid,
          WFDictionaryKey: 'job_id',
          WFInput: actionOutputAttachment(requestUuid, 'Contents of URL'),
        },
      },
      {
        WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
        WFWorkflowActionParameters: {
          GroupingIdentifier: okGroupId,
          WFCondition: 100,
          WFControlFlowMode: 0,
          WFInput: {
            Type: 'Variable',
            Variable: actionOutputAttachment(jobIdUuid, 'Dictionary Value'),
          },
        },
      },
      {
        WFWorkflowActionIdentifier: 'is.workflow.actions.notification',
        WFWorkflowActionParameters: {
          WFNotificationActionBody: textTokenString(`Queued: ${OBJ}`, {
            '{8, 1}': {
              OutputName: 'Dictionary Value',
              OutputUUID: jobIdUuid,
              Type: 'ActionOutput',
            },
          }),
          WFNotificationActionTitle: 'dudu',
        },
      },
      {
        WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
        WFWorkflowActionParameters: {
          GroupingIdentifier: okGroupId,
          WFControlFlowMode: 1,
        },
      },
      {
        WFWorkflowActionIdentifier: 'is.workflow.actions.notification',
        WFWorkflowActionParameters: {
          WFNotificationActionBody: textTokenString(OBJ, {
            '{0, 1}': {
              OutputName: 'Contents of URL',
              OutputUUID: requestUuid,
              Type: 'ActionOutput',
            },
          }),
          WFNotificationActionTitle: 'dudu failed',
        },
      },
      {
        WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
        WFWorkflowActionParameters: {
          GroupingIdentifier: okGroupId,
          WFControlFlowMode: 2,
        },
      },
      {
        WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
        WFWorkflowActionParameters: {
          GroupingIdentifier: urlGroupId,
          WFControlFlowMode: 1,
        },
      },
      {
        WFWorkflowActionIdentifier: 'is.workflow.actions.notification',
        WFWorkflowActionParameters: {
          WFNotificationActionBody: 'No URL found in Share input or clipboard.',
          WFNotificationActionTitle: 'dudu',
        },
      },
      {
        WFWorkflowActionIdentifier: 'is.workflow.actions.conditional',
        WFWorkflowActionParameters: {
          GroupingIdentifier: urlGroupId,
          WFControlFlowMode: 2,
        },
      },
    ],
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const defaults = readConfigDefaults(opts.configPath);
  const baseUrl = (opts.url || defaults.url).replace(/\/+$/, '');
  const apiToken = opts.token || defaults.token;
  const endpointUrl = `${baseUrl}/jobs`;
  const outPath = path.resolve(opts.out || path.join(os.tmpdir(), `${opts.name}.shortcut`));

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
${toPlistXmlValue(buildWorkflow(endpointUrl, apiToken))}
</plist>
`;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dudu-shortcut-'));
  const unsignedPath = path.join(tmpDir, 'unsigned.shortcut');
  try {
    fs.writeFileSync(unsignedPath, xml, 'utf8');
    execFileSync('plutil', ['-lint', unsignedPath], { stdio: 'pipe' });
    execFileSync('plutil', ['-convert', 'binary1', unsignedPath], { stdio: 'pipe' });
    fs.mkdirSync(path.dirname(outPath), { recursive: true });

    if (opts.unsigned) {
      fs.copyFileSync(unsignedPath, outPath);
      console.log(`Generated unsigned shortcut: ${outPath}`);
    } else {
      execFileSync('shortcuts', ['sign', '--mode', opts.mode, '--input', unsignedPath, '--output', outPath], {
        stdio: 'inherit',
      });
      console.log(`Generated signed shortcut (${opts.mode}): ${outPath}`);
    }
    console.log(`Target endpoint: ${endpointUrl}`);
    if (baseUrl.includes('127.0.0.1') || baseUrl.includes('localhost')) {
      console.log('Note: for iPhone/iPad, re-run with --url http://<your-mac-lan-or-tailscale>:8787');
    }

    if (opts.open) {
      execFileSync('open', [outPath], { stdio: 'inherit' });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
