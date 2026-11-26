export type ObservationState = {
  revision: number;
  snapshotId?: string;
};

type EvidenceOrigin = ObservationState & { tabId: string };

export type BrowserEvidence =
  | { purpose: "tabs"; tabIds: string[] }
  | (EvidenceOrigin & {
      snapshotId: string;
      generation: "fresh" | "cached";
      wholePage: boolean;
      documentUrl: string;
      signature?: bigint;
      heading?: string;
    } & ({ purpose: "snapshot" } | { purpose: "search"; queryKey: string }))
  | (EvidenceOrigin & {
      purpose: "search-miss";
      snapshotId: string;
      queryKey: string;
    })
  | (EvidenceOrigin & { purpose: "element" })
  | (EvidenceOrigin & { purpose: "screenshot"; viewportSignature?: bigint })
  | (EvidenceOrigin & {
      purpose: "navigation";
      destination: string;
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
