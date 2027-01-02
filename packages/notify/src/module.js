/**
 * Worker module for notifications and email (ADR-0013).
 */
import {
  createDeliverHandler, createSendEmailHandler, createSendEmailTokenHandler, createSendInvitationHandler, createSendRegistrationHandler,
  DELIVER_JOB, NOTIFY_QUEUE, SEND_EMAIL_JOB, SEND_EMAIL_TOKEN_JOB, SEND_INVITATION_JOB, SEND_REGISTRATION_JOB,
} from './delivery.js';
import { createMailer } from './mailer.js';
import { RENDERERS } from './renderers.js';

/** @param {{ config: object, mailer?: ReturnType<typeof createMailer> }} deps */
export function createNotifyModule({ config, mailer = createMailer(config) }) {
  return {
    jobHandlers: {
      [DELIVER_JOB]: createDeliverHandler({ mailer }),
      [SEND_EMAIL_JOB]: createSendEmailHandler({ mailer, config }),
      [SEND_EMAIL_TOKEN_JOB]: createSendEmailTokenHandler({ mailer, config }),
      [SEND_INVITATION_JOB]: createSendInvitationHandler({ mailer, config }),
      [SEND_REGISTRATION_JOB]: createSendRegistrationHandler({ mailer, config }),
    },
    // Own queue: slow or failing email never delays ingestion, and vice versa.
    jobQueues: { [DELIVER_JOB]: NOTIFY_QUEUE, [SEND_EMAIL_JOB]: NOTIFY_QUEUE, [SEND_EMAIL_TOKEN_JOB]: NOTIFY_QUEUE, [SEND_INVITATION_JOB]: NOTIFY_QUEUE, [SEND_REGISTRATION_JOB]: NOTIFY_QUEUE },
    subscriptions: Object.fromEntries(Object.keys(RENDERERS).map((eventType) => [eventType, [DELIVER_JOB]])),
  };
}
