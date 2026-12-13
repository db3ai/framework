import { InAppRecord } from '@db3.ai/app/in-app';
import { NotificationRecord } from '@db3.ai/app/notifications';
import { QueuedJob, FailedJob, QueueWorkerRecord } from '@db3.ai/app/queue';
import { ScheduledOccurrence } from '@db3.ai/app/scheduler';
import { AuthProvider, PasswordLoginAttempt, AuthToken, PasswordResetToken, AuthTwoFactor, AuthPasskey, UserIdentity } from '@db3.ai/app/auth';
import { AiConversation, AiMemory, AiMessage, AiRequest, AiRateLimitBucket, AiRateLimitReservation } from '@db3.ai/app/ai';
import { Note } from '../models/Note';
import { CollaborationRoom } from '../models/CollaborationRoom';
import { RoomAccess } from '../models/RoomAccess';

/** Complete model registry used by the app's committed migration workflow. */
export const models = [QueuedJob, FailedJob, QueueWorkerRecord, ScheduledOccurrence, CollaborationRoom, RoomAccess, InAppRecord, NotificationRecord, UserIdentity, AuthProvider, PasswordLoginAttempt, AuthToken, PasswordResetToken, AuthTwoFactor, AuthPasskey, Note, AiConversation, AiRateLimitBucket, AiRequest, AiMessage, AiRateLimitReservation, AiMemory];
