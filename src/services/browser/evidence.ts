export type ObservationState = {
  revision: number;
  snapshotId?: string;
  document?: DocumentIdentity;
  targetKey?: (ref: string) => bigint | undefined;
};

export type DocumentIdentity = { id: number; route: bigint };

type EvidenceOrigin = ObservationState & { tabId: string };

export type SourceFact =
  | { kind: "excerpt" | "paragraph"; text: string }
  | { kind: "definition"; term: string; definition: string }
  | { kind: "row"; cells: string[] };

export type SourceRead = {
  kind: "overview" | "focused" | "text" | "section";
  // Internal main-frame document identity; never serialize this in a request.
  documentId: number;
  // Allows exact deduplication across reloads/revisits, not target validation.
  routeKey?: bigint;
  heading?: string;
  facts: SourceFact[];
  truncated: boolean;
};

export type BrowserEvidence =
  | { purpose: "tabs"; tabIds: string[] }
  | (EvidenceOrigin & {
      snapshotId: string;
      generation: "fresh" | "cached";
      wholePage: boolean;
      documentUrl: string;
      signature?: bigint;
      heading?: string;
      links?: readonly string[];
    } & (
        | { purpose: "snapshot"; source?: SourceRead }
        | { purpose: "search"; queryKey: string }
      ))
  | (EvidenceOrigin & {
      purpose: "search-miss";
      snapshotId: string;
      queryKey: string;
    })
  | (EvidenceOrigin & { purpose: "control-state" })
  | (EvidenceOrigin & { purpose: "document-text"; source?: SourceRead })
  | (EvidenceOrigin & { purpose: "screenshot"; viewportSignature?: bigint })
  | (EvidenceOrigin & {
      purpose: "navigation";
      destination: string;
      transition?: {
        from: DocumentIdentity;
        to: DocumentIdentity;
        label?: string;
      };
      link?: { sourceHeading: string; label: string };
    });

export type ReportBrowserEvidence = (evidence: BrowserEvidence) => void;

export function isRecoverySnapshot(
  evidence: BrowserEvidence,
): evidence is Extract<BrowserEvidence, { purpose: "snapshot" }> {
  return (
    evidence.purpose === "snapshot" &&
    evidence.generation === "fresh" &&
    evidence.wholePage
  );
}
