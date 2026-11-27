import { notFound } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import Link from 'next/link';
import ScheduleQueueEditor from './ScheduleQueueEditor';
import ViewerTimestamp from './ViewerTimestamp';

// --- TYPES ---
interface SystemConfig {
  id: number;
  default_total_days: number;
  default_time_of_day: string;
  default_fractions: number[];
  default_stage_rules?: Record<string, { receiver: string; template: string }>;
}

interface Practitioner {
  id: string;
  firm_name?: string;
  email?: string;
  default_total_days?: number | null;
  default_time_of_day?: string | null;
  default_fractions?: number[] | null;
  custom_stage_rules?: Record<string, { receiver: string; template: string }> | null;
}

interface EffectivePractitionerDefaults {
  id: string;
  firm_name?: string;
  email?: string;
  default_total_days: number;
  default_time_of_day: string;
  default_fractions: number[];
}

interface RequestedItem {
  id: string;
  session_id: string;
  document_title: string;
  is_uploaded: boolean;
  uploaded_at?: string | null;
  file_path?: string | null;
  file_name?: string | null;
}

interface RequestSession {
  id: string;
  token: string;
  practitioner_id: string;
  client_name: string;
  client_contact: string;
  client_timezone: string;
  pending: number;
  /** @trigger_managed Auto-maintained by `trg_inc/dec_session_pending_*` on `requested_items`. */
  events_queue: string[];
  events_total_count: number;
  events_sent_count: number;
  reminder_stage: number;
  last_event_time?: string | null;
  /** @trigger_managed Auto-copied as-is from `events_queue[1]` by `trg_sync_next_event_time`. */
  next_event_time: string | null;
  created_at: string;
  practitioners?: Practitioner | null;
  requested_items?: RequestedItem[];
}

interface EnrichedRequestedItem extends RequestedItem {
  downloadUrl: string | null;
}

// --- CONSTANTS ---
const FALLBACK_DEFAULTS = {
  TOTAL_DAYS: 7,
  TIME_OF_DAY: '09:00:00',
  FRACTIONS: [0.5, 0.3, 0.2] as number[],
  TIMEZONE: 'America/New_York',
} as const;

const ALLOWED_MIME_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/jpg'];
const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10MB

// --- CLIENT & DATA FETCHING UTILITIES ---

/**
 * Initializes a Supabase server client and attaches `x-session-token` so RLS policies
 * (`get_request_session_token()`) authorize anonymous client reads/updates and storage uploads.
 */
async function getSupabaseClient(sessionToken?: string) {
  const cookieStore = await cookies();
  
  const supabaseUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/[^\x00-\x7F]/g, '').trim();
  const supabaseKey = (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').replace(/[^\x00-\x7F]/g, '').trim();
  
  if (!supabaseUrl || !supabaseKey) {
    throw new Error('Missing Supabase Environment Variables');
  }

  return createServerClient(supabaseUrl, supabaseKey, {
    ...(sessionToken
      ? {
          global: {
            headers: {
              'x-session-token': sessionToken,
            },
          },
        }
      : {}),
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(cookiesToSet) {
        try {
          cookiesToSet.forEach(({ name, value, options }) =>
            cookieStore.set(name, value, options)
          );
        } catch {}
      },
    },
  });
}

function resolvePractitionerDefaults(
  practitioner?: Practitioner | null,
  systemConfig?: SystemConfig | null
): EffectivePractitionerDefaults {
  return {
    id: practitioner?.id || '',
    firm_name: practitioner?.firm_name,
    email: practitioner?.email,
    default_total_days:
      practitioner?.default_total_days ??
      systemConfig?.default_total_days ??
      FALLBACK_DEFAULTS.TOTAL_DAYS,
    default_time_of_day:
      practitioner?.default_time_of_day ??
      systemConfig?.default_time_of_day ??
      FALLBACK_DEFAULTS.TIME_OF_DAY,
    default_fractions:
      practitioner?.default_fractions ??
      systemConfig?.default_fractions ??
      FALLBACK_DEFAULTS.FRACTIONS,
  };
}

async function fetchSessionData(token: string) {
  const supabase = await getSupabaseClient(token);

  const [authResult, sessionResult, systemConfigResult] = await Promise.all([
    supabase.auth.getUser(),
    supabase
      .from('request_sessions')
      .select(`
        *,
        practitioners (*),
        requested_items (*)
      `)
      .eq('token', token)
      .maybeSingle(),
    supabase
      .from('system_config')
      .select('*')
      .eq('id', 1)
      .maybeSingle(),
  ]);

  const rawSession = sessionResult.data as RequestSession | null;

  if (sessionResult.error || !rawSession) {
    return null;
  }

  const effectivePractitioner = resolvePractitionerDefaults(
    rawSession.practitioners,
    systemConfigResult.data as SystemConfig | null
  );

  return {
    supabase,
    user: authResult.data.user,
    session: {
      ...rawSession,
      client_timezone: rawSession.client_timezone || FALLBACK_DEFAULTS.TIMEZONE,
      events_queue: rawSession.events_queue || [],
    },
    effectivePractitioner,
    requestedItems: (rawSession.requested_items || []) as RequestedItem[],
  };
}

// --- HELPERS ---

function sanitizeFileName(str: string): string {
  return str
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_');
}

function safeTimeZone(tz?: string | null): string {
  if (!tz) return FALLBACK_DEFAULTS.TIMEZONE;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return FALLBACK_DEFAULTS.TIMEZONE;
  }
}

// --- SERVER ACTIONS ---

/**
 * Updates `events_queue TIMESTAMPTZ[]` from practitioner-edited UTC ISO timestamps
 * (converted from the practitioner's browser timezone in `ScheduleQueueEditor`).
 * `trg_sync_next_event_time` automatically copies `events_queue[1]` into `next_event_time`.
 */
async function updateClientScheduleQueue(formData: FormData) {
  'use server';

  const sessionId = formData.get('session_id') as string;
  const token = formData.get('token') as string;
  const rawJson = formData.get('events_queue_utc_json') as string | null;
  if (!sessionId || !token || !rawJson) {
    throw new Error('Invalid schedule update payload.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error('Malformed schedule queue data.');
  }

  if (!Array.isArray(parsed)) {
    throw new Error('Schedule queue must be a list of timestamps.');
  }

  const validSortedQueue = parsed
    .filter((item): item is string => typeof item === 'string')
    .map((isoStr) => {
      const ms = Date.parse(isoStr);
      return Number.isNaN(ms) ? null : { iso: new Date(ms).toISOString(), ms };
    })
    .filter((entry): entry is { iso: string; ms: number } => entry !== null)
    .sort((a, b) => a.ms - b.ms)
    .map((entry) => entry.iso);

  const supabase = await getSupabaseClient(token);
  

  const { data, error } = await supabase
    .from('request_sessions')
    .update({
      events_queue: validSortedQueue,
      events_total_count: validSortedQueue.length,
      events_sent_count: 0,
      reminder_stage: 0,
    })
    .eq('id', sessionId)
    .select('id, events_queue');


  if (error) {
    throw new Error(`Failed to update schedule queue: ${error.message}`);
  }

  revalidatePath(`/${token}`);
}

/**
 * Adds a new requested document item. DB trigger `trg_inc_session_pending_insert`
 * increments `pending`, rebuilds `events_queue` via `build_session_events_queue()`,
 * resets `reminder_stage = 0`, and `trg_sync_next_event_time` updates `next_event_time`.
 */
async function addRequestedItem(formData: FormData) {
  'use server';

  const sessionId = formData.get('session_id') as string;
  const token = formData.get('token') as string;
  const documentTitle = formData.get('document_title') as string;

  if (!sessionId || !documentTitle || documentTitle.trim() === '') return;

  const supabase = await getSupabaseClient(token);

  const { error } = await supabase.from('requested_items').insert([
    {
      session_id: sessionId,
      document_title: documentTitle.trim(),
    },
  ]);

  if (error) {
    console.error('Error adding document item:', error.message);
    throw new Error(error.message);
  }

  revalidatePath(`/${token}`);
}

/**
 * Toggles `is_uploaded` status on `requested_items`.
 * DB triggers `trg_inc_session_pending_update` (TRUE -> FALSE) and
 * `trg_dec_session_pending_update` (FALSE -> TRUE) automatically maintain `pending`,
 * `events_queue`, `reminder_stage`, and `next_event_time`.
 */
async function toggleDocumentStatus(formData: FormData) {
  'use server';

  const itemId = formData.get('item_id') as string;
  const token = formData.get('token') as string;
  const currentStatus = formData.get('current_status') === 'true';

  const supabase = await getSupabaseClient(token);

  const { error } = await supabase
    .from('requested_items')
    .update({
      is_uploaded: !currentStatus,
      uploaded_at: !currentStatus ? new Date().toISOString() : null,
    })
    .eq('id', itemId);

  if (error) {
    throw new Error(`Failed to update item status: ${error.message}`);
  }

  revalidatePath(`/${token}`);
}

/**
 * Uploads client file to `<session_id>/<structuredFileName>` (matching `storage.objects` RLS)
 * and marks `requested_items.is_uploaded = true` (triggering `dec_session_pending_fun()`).
 */
async function uploadClientDocument(formData: FormData) {
  'use server';

  const itemId = formData.get('item_id') as string;
  const sessionId = formData.get('session_id') as string;
  const token = formData.get('token') as string;
  const clientName = (formData.get('client_name') as string) || 'Client';
  const docTitle = (formData.get('doc_title') as string) || 'Document';
  const file = formData.get('document_file') as File;

  if (!sessionId || !itemId || !token) {
    throw new Error('Missing session or item identifiers.');
  }

  if (!file || file.size === 0) {
    throw new Error('No valid file provided.');
  }

  if (file.size > MAX_FILE_SIZE_BYTES) {
    throw new Error('File size exceeds maximum limit of 10MB.');
  }

  if (!ALLOWED_MIME_TYPES.includes(file.type)) {
    throw new Error('Invalid file type. Allowed formats: PDF, JPG, PNG.');
  }

  const supabase = await getSupabaseClient(token);

  const lastDotIndex = file.name.lastIndexOf('.');
  const rawBaseName = lastDotIndex !== -1 ? file.name.substring(0, lastDotIndex) : file.name;
  const ext = lastDotIndex !== -1 ? file.name.substring(lastDotIndex + 1) : '';

  const timestamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '_').split('.')[0];
  const cleanClient = sanitizeFileName(clientName);
  const cleanTitle = sanitizeFileName(docTitle);
  const cleanOriginal = sanitizeFileName(rawBaseName);

  const structuredFileName = ext
    ? `${cleanClient}_${cleanTitle}_${timestamp}_${cleanOriginal}.${ext}`
    : `${cleanClient}_${cleanTitle}_${timestamp}_${cleanOriginal}`;

  const filePath = `${sessionId}/${structuredFileName}`;

  const { error: uploadError } = await supabase.storage
    .from('client-documents')
    .upload(filePath, file, { contentType: file.type, upsert: true });

  if (uploadError) {
    throw new Error(`Failed to upload file to storage: ${uploadError.message}`);
  }

  const { error: dbError } = await supabase
    .from('requested_items')
    .update({
      is_uploaded: true,
      uploaded_at: new Date().toISOString(),
      file_path: filePath,
      file_name: structuredFileName,
    })
    .eq('id', itemId);

  if (dbError) {
    throw new Error(`Failed to update database record: ${dbError.message}`);
  }

  revalidatePath(`/${token}`);
}

// --- PAGE ---
export default async function ClientSessionPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  const sessionData = await fetchSessionData(token);

  if (!sessionData) {
    notFound();
  }

  const { supabase, user, session, effectivePractitioner, requestedItems } = sessionData;
  const isOwner = Boolean(user && user.id === session.practitioner_id);
  const clientTz = safeTimeZone(session.client_timezone);

  const itemsWithUrls: EnrichedRequestedItem[] = await Promise.all(
    requestedItems.map(async (doc) => {
      let downloadUrl: string | null = null;

      if (isOwner && doc.is_uploaded && doc.file_path) {
        const { data } = await supabase.storage
          .from('client-documents')
          .createSignedUrl(doc.file_path, 3600);

        downloadUrl = data?.signedUrl || null;
      }

      return { ...doc, downloadUrl };
    })
  );

  return (
    <main className="max-w-5xl mx-auto p-6 space-y-8">
      {/* Header Section */}
      <div className="space-y-4">
        {isOwner && (
          <Link
            href="/"
            className="inline-flex items-center text-sm text-gray-600 hover:underline font-medium"
          >
            &larr; Back to Practitioner Dashboard
          </Link>
        )}

        <div className="bg-white border border-gray-200 rounded-xl p-6 shadow-sm flex justify-between items-start gap-4">
          <div>
            <h1 className="text-2xl font-bold text-gray-900">
              Document Portal: {session.client_name}
            </h1>
            <p className="text-sm text-gray-600 mt-1">
              Contact: <span className="font-medium">{session.client_contact}</span>
            </p>
            <p className="text-xs text-gray-500 mt-1">
              Client Timezone: <span className="font-medium">{clientTz}</span> • Stage:{' '}
              <span className="font-medium">{session.reminder_stage}</span>
              {session.next_event_time && (
                <>
                  {' '}
                  • Next Event:{' '}
                  <span className="font-medium">
                    <ViewerTimestamp isoTimestamp={session.next_event_time} />
                  </span>
                </>
              )}
            </p>
          </div>
          <span
            className={`px-3 py-1 rounded-full text-xs font-semibold ${
              session.pending === 0
                ? 'bg-green-100 text-green-800'
                : 'bg-yellow-100 text-yellow-800'
            }`}
          >
            Pending Items: {session.pending}
          </span>
        </div>
      </div>

      {/* Practitioner Configuration Panels */}
      {isOwner && (
        <section className="bg-blue-50/60 border border-blue-200 text-black rounded-xl p-6 shadow-sm space-y-6">
          {/* Add Document Action */}
          <div>
            <h2 className="text-lg font-semibold text-blue-900 mb-1">
              Add Requested Document
            </h2>
            <form action={addRequestedItem} className="flex gap-3 mt-3">
              <input type="hidden" name="session_id" value={session.id} />
              <input type="hidden" name="token" value={session.token} />
              <input
                type="text"
                name="document_title"
                placeholder="e.g. Form 16, Bank Statement, PAN Card"
                required
                className="flex-1 px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
              />
              <button
                type="submit"
                className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white font-medium text-sm rounded-lg shadow-sm"
              >
                Add Requirement
              </button>
            </form>
          </div>

          <hr className="border-blue-200" />

          {/* Interactive Date + Time Queue Editor in Viewer's Browser TZ */}
          <ScheduleQueueEditor
            sessionId={session.id}
            token={session.token}
            initialEventsQueue={session.events_queue}
            clientTimezone={clientTz}
            defaultTimeOfDay={effectivePractitioner.default_time_of_day}
            onSaveSchedule={updateClientScheduleQueue}
          />
        </section>
      )}

      {/* Requested Documents Table */}
      <section className="bg-white border border-gray-200 rounded-xl shadow-sm overflow-hidden">
        <div className="p-6 border-b border-gray-200">
          <h2 className="text-lg font-semibold text-gray-800">
            Required Documents
          </h2>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-gray-50 border-b border-gray-200 text-xs font-semibold text-gray-500 uppercase">
                <th className="px-6 py-3">Document Title</th>
                {isOwner && <th className="px-6 py-3">Practitioner View</th>}
                <th className="px-6 py-3">Action / Upload</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200 text-sm">
              {itemsWithUrls.length > 0 ? (
                itemsWithUrls.map((doc) => (
                  <tr key={doc.id} className="hover:bg-gray-50/50">
                    <td className="px-6 py-4 font-medium text-gray-900">
                      {doc.document_title}
                    </td>

                    {/* Practitioner Control Column */}
                    {isOwner && (
                      <td className="px-6 py-4 flex items-center gap-3">
                        {doc.downloadUrl ? (
                          <a
                            href={doc.downloadUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-xs text-blue-600 hover:underline font-semibold"
                          >
                            View File
                          </a>
                        ) : (
                          <span className="text-xs text-gray-400">No file</span>
                        )}

                        <form action={toggleDocumentStatus}>
                          <input type="hidden" name="item_id" value={doc.id} />
                          <input type="hidden" name="token" value={token} />
                          <input
                            type="hidden"
                            name="current_status"
                            value={String(doc.is_uploaded)}
                          />
                          <button
                            type="submit"
                            className={`px-2 py-1 text-xs rounded font-medium ${
                              doc.is_uploaded
                                ? 'bg-amber-100 text-amber-800 hover:bg-amber-200'
                                : 'bg-emerald-100 text-emerald-800 hover:bg-emerald-200'
                            }`}
                          >
                            {doc.is_uploaded ? 'Mark Pending' : 'Mark Completed'}
                          </button>
                        </form>
                      </td>
                    )}

                    {/* Client Action / Upload Column */}
                    <td className="px-6 py-4">
                      {!doc.is_uploaded ? (
                        <form action={uploadClientDocument} className="flex items-center gap-2">
                          <input type="hidden" name="item_id" value={doc.id} />
                          <input type="hidden" name="session_id" value={session.id} />
                          <input type="hidden" name="token" value={token} />
                          <input type="hidden" name="client_name" value={session.client_name} />
                          <input type="hidden" name="doc_title" value={doc.document_title} />
                          <input
                            type="file"
                            name="document_file"
                            accept=".pdf,.jpg,.jpeg,.png"
                            required
                            className="text-xs text-gray-600 file:mr-2 file:py-1 file:px-2.5 file:rounded-md file:border-0 file:text-xs file:font-medium file:bg-blue-50 file:text-blue-700 hover:file:bg-blue-100"
                          />
                          <button
                            type="submit"
                            className="px-3 py-1 bg-green-600 hover:bg-green-700 text-white text-xs font-medium rounded shadow-sm"
                          >
                            Upload
                          </button>
                        </form>
                      ) : (
                        <span className="text-xs text-gray-500 italic">
                          Submitted ({doc.file_name || 'File attached'})
                        </span>
                      )}
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td
                    colSpan={isOwner ? 3 : 2}
                    className="px-6 py-8 text-center text-gray-500"
                  >
                    No documents requested yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}