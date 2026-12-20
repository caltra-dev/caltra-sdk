import { z } from 'zod';

// Keep the wire format closed. Provider payloads, arbitrary end codes, media, ICE
// candidates and control tokens must never become part of a diagnostic.
export const LiveDisconnectCode=z.enum(['user_stopped','silence_timeout','call_time_limit','caller_ended',
  'provider_error','start_failed','access_revoked','insufficient_credit','owner_expired','unknown']);
export const CaltraLiveDisconnectSchema=z.strictObject({
  connectionId:z.uuidv4(),
  signal:z.enum(['provider-closed','provider-error','peer-failed','peer-closed','peer-disconnected',
    'channel-closed','channel-error','server-ended','relay-ended','relay-refused','relay-lost']),
  transport:z.enum(['webrtc','relay']),
  video:z.enum(['unavailable','off','starting','on']),
  peer:z.enum(['new','connecting','connected','disconnected','failed','closed']).nullable(),
  ice:z.enum(['new','checking','connected','completed','disconnected','failed','closed']).nullable(),
  channel:z.enum(['connecting','open','closing','closed']).nullable(),
  visibility:z.enum(['hidden','visible']).nullable(),
  online:z.boolean().nullable(),
  elapsedMs:z.int().nonnegative(),
  serverStatus:z.enum(['starting','active','ending','ended','failed']).nullable(),
  endCode:LiveDisconnectCode.nullable(),
});

/** First terminal signal observed by this tab, before teardown changes the media states. */
export type CaltraLiveDisconnect=z.infer<typeof CaltraLiveDisconnectSchema>;
