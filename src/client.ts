export type ImageAspectRatio = "1:1" | "16:9" | "4:3" | "3:4" | "9:16";
export type VideoAspectRatio = "16:9" | "9:16";
export type VideoDuration = 4 | 6 | 8;
export type VideoResolution = "720p" | "1080p";

export interface PlantainClientOptions {
  apiKey: string;
  baseUrl?: string;
  pollIntervalMs?: number;
  imageTimeoutMs?: number;
  videoTimeoutMs?: number;
}

export interface JobStatus {
  id: string;
  status: "queued" | "running" | "succeeded" | "failed";
  aspect_ratio: string;
  tier?: string;
  media?: "image" | "video";
  duration_s?: number;
  resolution?: string;
  credits?: number;
  credits_left?: number;
  expected_wait?: string;
  queue_position?: number;
  estimated_wait_s?: number | null;
  image_url?: string;
  video_url?: string;
  error?: string;
  created_at?: number;
  finished_at?: number | null;
}

export interface AccountInfo {
  name: string;
  credits: number;
  credits_expire_at?: number;
  tiers?: string[];
  [key: string]: unknown;
}

export interface GeneratedMedia {
  job: JobStatus;
  data: Buffer;
  contentType: string;
}

export class PlantainError extends Error {
  constructor(
    message: string,
    public readonly statusCode?: number,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "PlantainError";
  }
}

export class PlantainClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly pollIntervalMs: number;
  private readonly imageTimeoutMs: number;
  private readonly videoTimeoutMs: number;

  constructor(options: PlantainClientOptions) {
    if (!options.apiKey || !options.apiKey.trim()) {
      throw new PlantainError(
        "Missing PLANTAIN_API_KEY. Sign in at https://getplantain.com/signin to get an API key (includes 5 free credits).",
      );
    }
    this.apiKey = options.apiKey.trim();
    this.baseUrl = (options.baseUrl || "https://getplantain.com").replace(/\/+$/, "");
    this.pollIntervalMs = options.pollIntervalMs ?? 2000;
    this.imageTimeoutMs = options.imageTimeoutMs ?? 10 * 60 * 1000;
    this.videoTimeoutMs = options.videoTimeoutMs ?? 15 * 60 * 1000;
  }

  private async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers || {}),
      },
    });

    if (!res.ok) {
      throw await this.buildError(res);
    }

    return (await res.json()) as T;
  }

  private async requestBuffer(path: string): Promise<{ data: Buffer; contentType: string }> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
      },
    });

    if (!res.ok) {
      throw await this.buildError(res);
    }

    const arrayBuffer = await res.arrayBuffer();
    return {
      data: Buffer.from(arrayBuffer),
      contentType: res.headers.get("content-type") || "application/octet-stream",
    };
  }

  private async buildError(res: Response): Promise<PlantainError> {
    let detail = "";
    try {
      const text = await res.text();
      try {
        const parsed = JSON.parse(text) as { detail?: unknown };
        if (typeof parsed.detail === "string") {
          detail = parsed.detail;
        } else if (parsed.detail !== undefined) {
          detail = JSON.stringify(parsed.detail);
        } else {
          detail = text;
        }
      } catch {
        detail = text;
      }
    } catch {
      detail = res.statusText;
    }

    const retryHeader = res.headers.get("retry-after");
    const retryAfter = retryHeader ? Number.parseInt(retryHeader, 10) : undefined;
    const suffix = detail ? `: ${detail}` : "";

    if (res.status === 401) {
      return new PlantainError(
        `Authentication failed (401)${suffix}. Check PLANTAIN_API_KEY or generate a new key at https://getplantain.com/account.`,
        401,
      );
    }
    if (res.status === 402) {
      return new PlantainError(
        `Insufficient credits (402)${suffix}. Top up at https://getplantain.com/account.`,
        402,
      );
    }
    if (res.status === 429) {
      return new PlantainError(
        `Rate limited or queue busy (429)${suffix}.`,
        429,
        Number.isFinite(retryAfter) ? retryAfter : undefined,
      );
    }
    return new PlantainError(`Plantain API error (${res.status})${suffix}`, res.status);
  }

  async getAccount(): Promise<AccountInfo> {
    return this.requestJson<AccountInfo>("/v1/account");
  }

  async generateImage(params: {
    prompt: string;
    aspectRatio?: ImageAspectRatio;
  }): Promise<GeneratedMedia> {
    const submitted = await this.requestJson<JobStatus>("/v1/images", {
      method: "POST",
      body: JSON.stringify({
        prompt: params.prompt,
        aspect_ratio: params.aspectRatio ?? "1:1",
        tier: "standard",
      }),
    });

    const finished = await this.pollUntilDone(`/v1/images/${encodeURIComponent(submitted.id)}`, this.imageTimeoutMs);
    const { data, contentType } = await this.requestBuffer(`/v1/images/${encodeURIComponent(finished.id)}/content`);
    return {
      job: { ...finished, credits_left: submitted.credits_left },
      data,
      contentType,
    };
  }

  async generateVideo(params: {
    prompt: string;
    durationS?: VideoDuration;
    aspectRatio?: VideoAspectRatio;
    resolution?: VideoResolution;
  }): Promise<GeneratedMedia> {
    const submitted = await this.requestJson<JobStatus>("/v1/videos", {
      method: "POST",
      body: JSON.stringify({
        prompt: params.prompt,
        duration_s: params.durationS ?? 8,
        aspect_ratio: params.aspectRatio ?? "16:9",
        resolution: params.resolution ?? "720p",
      }),
    });

    const finished = await this.pollUntilDone(`/v1/videos/${encodeURIComponent(submitted.id)}`, this.videoTimeoutMs);
    const { data, contentType } = await this.requestBuffer(`/v1/videos/${encodeURIComponent(finished.id)}/content`);
    return {
      job: { ...finished, credits_left: submitted.credits_left },
      data,
      contentType,
    };
  }

  private async pollUntilDone(statusPath: string, timeoutMs: number): Promise<JobStatus> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const job = await this.requestJson<JobStatus>(statusPath);
      if (job.status === "succeeded") {
        return job;
      }
      if (job.status === "failed") {
        throw new PlantainError(
          `Generation failed (credits were automatically refunded): ${job.error || "unknown error"}`,
        );
      }
      if (Date.now() >= deadline) {
        throw new PlantainError(
          `Timed out waiting for job ${job.id} (last status: ${job.status}). It may still finish; check ${this.baseUrl}${statusPath}.`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
    }
  }
}
