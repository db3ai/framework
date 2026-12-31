import { InAppRecord } from '@db3.ai/app/in-app';
import { NotificationPreference, NotificationRecord } from '@db3.ai/app/notifications';
import { PushSubscriptionRecord } from '@db3.ai/app/push';
import { QueuedJob, FailedJob, QueueWorkerRecord, RunnableJob, JobRunAttempt, JobRunEvent } from '@db3.ai/app/queue';
import { ScheduledOccurrence } from '@db3.ai/app/scheduler';
import { AuthPasskey, AuthProvider, PasswordLoginAttempt, AuthToken, PasswordResetToken, AuthTwoFactor } from '@db3.ai/app/auth';
import { BillingAccount, BillingCharge, BillingCreditAllowance, BillingCreditGrant, BillingCreditHold, BillingCreditSpend, BillingEventRecord, BillingUsageRecord, BillingUseRecord } from '@db3.ai/app/billing';
import { AiConversation, AiMemory, AiMessage, AiRequest, AiRateLimitBucket, AiRateLimitReservation } from '@db3.ai/app/ai';
import { FLOW_MODELS } from '@db3.ai/app/flows';
import { MediaFile, MediaItem, MediaLibrary } from '@db3.ai/app/media';
import { Note } from '../models/Note';
import { CollaborationRoom } from '../models/CollaborationRoom';
import { RoomAccess } from '../models/RoomAccess';
import { RecoveryAdmission } from '../auth/RecoveryAdmission';
import { RecoveryMailDelivery } from '../auth/RecoveryMailDelivery';
import { NoteAttachment } from '../models/NoteAttachment';
import { NoteWorkspace } from '../models/NoteWorkspace';
import { NoteProviderHold } from '../models/NoteProviderHold';
import { NotesIdentity } from '../models/NotesIdentity';

/** Complete model registry used by the app's committed migration workflow. */
export const models = [QueuedJob, FailedJob, QueueWorkerRecord, RunnableJob, JobRunAttempt, JobRunEvent, ScheduledOccurrence, CollaborationRoom, RoomAccess, InAppRecord, NotificationRecord, NotificationPreference, PushSubscriptionRecord, NotesIdentity, AuthProvider, PasswordLoginAttempt, AuthToken, PasswordResetToken, AuthTwoFactor, AuthPasskey, Note, AiConversation, AiRateLimitBucket, AiRequest, AiMessage, AiRateLimitReservation, AiMemory, RecoveryAdmission, RecoveryMailDelivery, MediaLibrary, MediaFile, MediaItem, NoteAttachment, NoteWorkspace, NoteProviderHold, BillingAccount, BillingCharge, BillingUsageRecord, BillingUseRecord, BillingCreditAllowance, BillingCreditGrant, BillingCreditHold, BillingCreditSpend, BillingEventRecord, ...FLOW_MODELS];
