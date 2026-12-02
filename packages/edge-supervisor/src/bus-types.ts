import type {
  BlobsGetRequest,
  DeliveryResolutionRequest,
  DeliverySettleRequest,
  DeliverySettleResponse,
  DeliveryStartRequest,
  DeliveryStartResponse,
  EdgeErrorResponse,
  PermitsNextRequest,
  PermitsNextResponse,
  TakeoverAckRequest,
  TakeoverAckResponse,
  TranscriptAppendResult,
  TranscriptAppendWrite,
} from "@codecast/edge-contract";

export type DeliveryReceipt = {
  readonly delivery_id: string;
  readonly provider_item_id: string;
  readonly turn: string;
};

export type ProviderDeliverInput =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "local-image"; readonly path: string };

export type ProviderDeliverOutcome =
  | { readonly status: "delivered"; readonly receipt: DeliveryReceipt }
  | { readonly status: "duplicate"; readonly receipt: DeliveryReceipt }
  | {
      readonly status: "in_doubt";
      readonly reason: "best-effort" | "unknown";
      readonly code: string;
      readonly message: string;
      readonly retry_after_ms?: number;
    }
  | {
      readonly status: "failed";
      readonly retryable: boolean;
      readonly code: string;
      readonly message: string;
      readonly retry_after_ms?: number;
    }
  | {
      readonly status: "stale";
      readonly observed: {
        readonly kind: "turn";
        readonly turn: string | null;
      };
    };

export type ProviderRecoverOutcome =
  | { readonly status: "delivered"; readonly receipt: DeliveryReceipt }
  | {
      readonly status: "failed";
      readonly retryable: false;
      readonly resolution_evidence: string;
    }
  | {
      readonly status: "in_doubt";
      readonly code: string;
      readonly message: string;
      readonly retry_after_ms?: number;
    }
  | { readonly status: "busy"; readonly retry_after_ms: number };

export type TranscriptUplinkSubmission =
  | TranscriptAppendResult
  | { readonly status: "legacy" };

export type TranscriptUplinkFailure = {
  readonly ok: false;
  readonly message: string;
  readonly startup_read_failure?: boolean;
  readonly spool_path?: string;
};

export type EdgeBusResult<T> =
  | { readonly ok: true; readonly response: T }
  | {
      readonly ok: false;
      readonly retryable: boolean;
      readonly code: string;
      readonly retry_after_ms?: number;
    };

export type EdgeBlobResult =
  | {
      readonly ok: true;
      readonly content_type: string;
      readonly bytes: Uint8Array;
    }
  | {
      readonly ok: false;
      readonly retryable: boolean;
      readonly code: string;
      readonly retry_after_ms?: number;
    };

export type IngestTranscriptSource = "claude" | "cursor" | "cursor_db" | "hook";

export type BusMessage =
  | {
      readonly kind: "delivery.wake";
      readonly session: string;
      readonly run: number;
      readonly fencing_token: string;
      readonly send_new?: boolean;
    }
  | {
      readonly kind: "delivery.stop";
      readonly session: string;
      readonly run?: number;
    }
  | {
      readonly kind: "delivery.settled";
      readonly session: string;
      readonly run: number;
      readonly delivery_id: string;
      readonly attempt_id: string;
      readonly outcome:
        | "delivered"
        | "duplicate"
        | "in_doubt"
        | "failed"
        | "stale";
      readonly retry_after_ms?: number;
    }
  | {
      readonly kind: "edge.permits.next";
      readonly request_id: string;
      readonly session: string;
      readonly request: PermitsNextRequest;
    }
  | ({
      readonly kind: "edge.permits.next.result";
      readonly request_id: string;
      readonly session: string;
    } & EdgeBusResult<Exclude<PermitsNextResponse, EdgeErrorResponse>>)
  | {
      readonly kind: "edge.delivery.start";
      readonly request_id: string;
      readonly session: string;
      readonly request: DeliveryStartRequest;
    }
  | ({
      readonly kind: "edge.delivery.start.result";
      readonly request_id: string;
      readonly session: string;
    } & EdgeBusResult<Exclude<DeliveryStartResponse, EdgeErrorResponse>>)
  | {
      readonly kind: "edge.delivery.settle";
      readonly request_id: string;
      readonly session: string;
      readonly request: DeliverySettleRequest | DeliveryResolutionRequest;
    }
  | ({
      readonly kind: "edge.delivery.settle.result";
      readonly request_id: string;
      readonly session: string;
    } & EdgeBusResult<Exclude<DeliverySettleResponse, EdgeErrorResponse>>)
  | {
      readonly kind: "edge.takeover.ack";
      readonly request_id: string;
      readonly session: string;
      readonly request: TakeoverAckRequest;
    }
  | ({
      readonly kind: "edge.takeover.ack.result";
      readonly request_id: string;
      readonly session: string;
    } & EdgeBusResult<Exclude<TakeoverAckResponse, EdgeErrorResponse>>)
  | {
      readonly kind: "edge.blob.get";
      readonly request_id: string;
      readonly session: string;
      readonly request: BlobsGetRequest;
    }
  | ({
      readonly kind: "edge.blob.get.result";
      readonly request_id: string;
      readonly session: string;
    } & EdgeBlobResult)
  | {
      readonly kind: "provider.deliver";
      readonly request_id: string;
      readonly session: string;
      readonly run: number;
      readonly fencing_token: string;
      readonly delivery_id: string;
      readonly attempt_id: string;
      readonly seq: number;
      readonly intent: "steer" | "queue";
      readonly sender: {
        readonly kind: "person" | "agent";
        readonly id: string;
      };
      readonly expected?: { readonly kind: "turn"; readonly turn: string };
      readonly baton_token?: number | null;
      readonly input: readonly ProviderDeliverInput[];
    }
  | {
      readonly kind: "provider.deliver.cancel";
      readonly request_id: string;
    }
  | {
      readonly kind: "provider.deliver.result";
      readonly request_id: string;
      readonly delivery_id: string;
      readonly attempt_id: string;
      readonly outcome: ProviderDeliverOutcome;
    }
  | {
      readonly kind: "provider.recover";
      readonly request_id: string;
      readonly session: string;
      readonly run: number;
      readonly fencing_token: string;
      readonly delivery_id: string;
      readonly attempt_id: string;
      readonly expected?: { readonly kind: "turn"; readonly turn: string };
      readonly baton_token?: number | null;
    }
  | {
      readonly kind: "provider.recover.result";
      readonly request_id: string;
      readonly delivery_id: string;
      readonly attempt_id: string;
      readonly outcome: ProviderRecoverOutcome;
    }
  | {
      readonly kind: "provider.receipt";
      readonly session: string;
      readonly run: number;
      readonly delivery_id: string;
      readonly provider_item_id: string;
      readonly turn: string;
    }
  | {
      readonly kind: "ingest.transcript.enqueue";
      readonly source: IngestTranscriptSource;
      readonly client: string;
      readonly key: string;
      readonly session_id: string;
      readonly file_path: string;
      readonly project_path?: string;
    }
  | {
      readonly kind: "ingest.transcript.drain";
    }
  | {
      readonly kind: "ingest.transcript.stop";
      readonly key?: string;
    }
  | {
      readonly kind: "ingest.uplink.submit";
      readonly request_id: string;
      readonly write: TranscriptAppendWrite;
    }
  | ({
      readonly kind: "ingest.uplink.submit.result";
      readonly request_id: string;
    } & (
      | { readonly ok: true; readonly submission: TranscriptUplinkSubmission }
      | TranscriptUplinkFailure
    ))
  | {
      readonly kind: "ingest.uplink.replay";
      readonly request_id: string;
      readonly conversation_id: string;
    }
  | ({
      readonly kind: "ingest.uplink.replay.result";
      readonly request_id: string;
    } & ({ readonly ok: true } | TranscriptUplinkFailure))
  | {
      readonly kind: "session.process.register";
      readonly session_id: string;
      readonly agent_type: string;
    }
  | {
      readonly kind: "session.process.reconcile";
      readonly platform?: string;
    }
  | {
      readonly kind: "session.process.validate";
    }
  | {
      readonly kind: "session.process.reap_orphans";
    }
  | {
      readonly kind: "session.process.forget";
      readonly session_id: string;
    }
  | {
      readonly kind: "session.process.teardown";
      readonly request_id: string;
      readonly conversation_id: string;
      readonly session_id_hint?: string;
      readonly retire_workspace?: boolean;
      readonly keep_turn_claims?: boolean;
      readonly agent_switch?: boolean;
    }
  | {
      readonly kind: "session.process.teardown.result";
      readonly request_id: string;
      readonly result?: string;
      readonly error?: string;
    }
  | {
      readonly kind: "session.process.stop_local";
      readonly request_id: string;
      readonly conversation_id: string;
      readonly session_id?: string;
    }
  | {
      readonly kind: "session.process.stop_local.result";
      readonly request_id: string;
      readonly error?: string;
    }
  | {
      readonly kind: "session.process.kill_panes";
      readonly request_id: string;
      readonly conversation_id: string;
      readonly session_id_hint?: string;
      readonly context: string;
    }
  | {
      readonly kind: "session.process.kill_panes.result";
      readonly request_id: string;
      readonly killed: number;
      readonly error?: string;
    };

export type BusMessageKind = BusMessage["kind"];

export type BusMessageOf<K extends BusMessageKind> = Extract<
  BusMessage,
  { readonly kind: K }
>;
