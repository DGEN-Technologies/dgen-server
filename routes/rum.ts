import { rumTracker, validateClientRumPayload } from "../lib/monitoring/rum";

export default {
  async ingest(req: any, res: any) {
    let body = req.body;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {
        return res.code(400).send({ error: "Invalid JSON" });
      }
    }
    const result = validateClientRumPayload(body);
    if (!result.ok) {
      return res.code(400).send({ error: result.error });
    }
    rumTracker.record(result.event);
    return res.code(204).send();
  },
};
