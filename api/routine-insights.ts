import { GoogleGenerativeAI } from '@google/generative-ai';
import { createHash } from 'crypto';
import type { ExpressLikeResponse, ServerlessRequest } from './emergency-advisory';
import type { GenAIRoutinePlan, RoutineHourItem, UrbanZone, VulnerabilityPersona } from '../src/types';

interface RoutineRequestBody {
  persona?: Partial<VulnerabilityPersona>;
  zone?: Partial<UrbanZone>;
  language?: string;
  customContext?: string;
  forceRefresh?: boolean;
}

const DEFAULT_PERSONA: VulnerabilityPersona = {
  id: 'asthmatic',
  label: 'Asthmatic & COPD Patient',
  category: 'asthmatic',
  respiratoryMinuteVol: 14,
  highRiskThresholdAQI: 100,
  clinicalNote: 'Bronchial hyperreactivity risk elevated during acute winter smog.',
  iconName: 'ShieldAlert',
};

const DEFAULT_ZONE: UrbanZone = {
  zoneId: 'delhi-anand-vihar',
  name: 'Anand Vihar Transit Corridor',
  city: 'Delhi NCR',
  aqi: 438,
  severity: 'hazardous',
  primaryPollutant: 'pm25',
  pollutants: { pm25: 395, pm10: 520, no2: 98, co: 4.8, o3: 35, so2: 42 },
  inversion: {
    lapseRate: 2.8,
    surfaceTemp: 11,
    boundaryLayerHeight: 85,
    isInversionActive: true,
    inversionStrength: 'Severe',
    breakupWindowEst: '1:15 PM - 3:30 PM (Solar Peak)',
  },
  historicalSparkline: [280, 310, 350, 390, 415, 438, 442, 435, 420, 380, 340, 438],
  lastUpdated: 'Just now (Live Modeled)',
};

const cache = new Map<string, { data: GenAIRoutinePlan; time: number }>();

function hashObj(obj: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16);
}

function buildFallbackPlan(persona: VulnerabilityPersona, zone: UrbanZone): GenAIRoutinePlan {
  const isSevere = zone.aqi >= 300;
  const isInverted = zone.inversion?.isInversionActive ?? true;
  const safeWindow = isInverted
    ? '1:00 PM - 3:30 PM (Solar Convection Peak)'
    : isSevere
      ? '12:30 PM - 2:30 PM'
      : '10:00 AM - 4:00 PM';

  const hourlySchedule: RoutineHourItem[] = [
    {
      timeSlot: '07:00 AM - 09:00 AM',
      activity: 'Morning Commute & School Run',
      recommendedAction: isSevere
        ? 'STRICT INDOOR / CLOSED VEHICLE: Ground inversion traps diesel soot. Seal windows, run HEPA, delay non-essential trips.'
        : 'Wear N95/FFP2 mask; avoid open-air walking along arterial roads.',
      locationType: 'indoor',
      riskScore: isSevere ? 'prohibited' : 'high',
      scientificRationale:
        'Nocturnal boundary layer inversion concentrates ultrafine PM2.5 near street level during morning ventilation.',
      impactMetric: 'Avoids ~145 µg of inhaled particulate matter',
    },
    {
      timeSlot: '09:00 AM - 12:00 PM',
      activity: 'Workplace / Study Hours',
      recommendedAction: 'Continuous indoor filtration (target 4 ACH). Keep external windows latched with door sweep seals.',
      locationType: 'indoor',
      riskScore: 'low',
      scientificRationale: 'Indoor sealed spaces with HEPA/MERV-13 filtration reduce PM2.5 by 75-88%.',
      impactMetric: 'Reduces indoor PM2.5 to < 35 µg/m³',
    },
    {
      timeSlot: '01:00 PM - 03:30 PM',
      activity: 'Solar Dispersion Window & Errands',
      recommendedAction: 'OPTIMAL SOLAR WINDOW: Conduct brief essential outdoor tasks or 20-minute cross-ventilation.',
      locationType: 'outdoor',
      riskScore: isSevere ? 'moderate' : 'low',
      scientificRationale: 'Solar surface heating breaks nocturnal inversion caps, diluting ground particulate density.',
      impactMetric: 'Optimal balance of dispersion vs smog exposure',
    },
    {
      timeSlot: '04:00 PM - 07:00 PM',
      activity: 'Evening Commute',
      recommendedAction: 'Prefer subterranean Metro or AC electric transit with internal recirculation.',
      locationType: 'transit',
      riskScore: isSevere ? 'high' : 'moderate',
      scientificRationale: 'Filtered transit reduces roadside ultrafine deposition by ~85%.',
      impactMetric: 'Averts 85% of traffic emissions inhalation',
    },
    {
      timeSlot: '07:00 PM - 10:00 PM',
      activity: 'Evening Recovery & Sleep Filtration',
      recommendedAction: 'Run bedroom HEPA purifier 45 minutes prior to sleep at Medium-High speed.',
      locationType: 'indoor',
      riskScore: 'low',
      scientificRationale: 'Purified sleep environments lower nocturnal airway inflammation and hypoxemia risk.',
      impactMetric: 'Maintains sleeping PM2.5 < 15 µg/m³',
    },
  ];

  const pm25 = zone.pollutants?.pm25 ?? 250;
  const ve = persona.respiratoryMinuteVol || 14;
  const avoidedUg = Math.round(((240 * ve * 0.001 * pm25 * 0.65) - (240 * ve * 0.001 * pm25 * 0.65 * 0.15)));

  return {
    personaId: persona.id,
    zoneId: zone.zoneId,
    currentAqi: zone.aqi,
    advisoryHeadline: isSevere
      ? `SEVERE SMOG ALERT: Ground Inversion Active in ${zone.name}. Restrict ${persona.label} to Solar Midday Window.`
      : `Elevated Pollution in ${zone.name}: Maintain Indoor Filtration and Follow Inversion-Aware Schedule.`,
    safeOutdoorWindow: safeWindow,
    hourlySchedule,
    biomedicalSummary: `Targeted clinical protection for ${persona.label} (VE ${ve} L/min) at AQI ${zone.aqi} (${zone.severity}). Following this schedule avoids an estimated ${avoidedUg} µg of deep alveolar particulate deposition.`,
    modeledInhaledDoseAvoidedUg: avoidedUg,
    generatedAt: new Date().toISOString(),
    source: 'deterministic-fallback',
  };
}

function normalizeSchedule(raw: unknown, fallbackSchedule: RoutineHourItem[]): RoutineHourItem[] {
  if (!Array.isArray(raw) || raw.length === 0) return fallbackSchedule;
  const validLocations = new Set(['indoor', 'outdoor', 'transit']);
  const validRisks = new Set(['low', 'moderate', 'high', 'prohibited']);

  const items: RoutineHourItem[] = raw
    .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'))
    .map((entry, idx) => {
      const fb = fallbackSchedule[idx % fallbackSchedule.length];
      const loc = typeof entry.locationType === 'string' && validLocations.has(entry.locationType)
        ? (entry.locationType as RoutineHourItem['locationType'])
        : fb.locationType;
      const risk = typeof entry.riskScore === 'string' && validRisks.has(entry.riskScore)
        ? (entry.riskScore as RoutineHourItem['riskScore'])
        : fb.riskScore;

      return {
        timeSlot: typeof entry.timeSlot === 'string' && entry.timeSlot.trim() ? entry.timeSlot.trim() : fb.timeSlot,
        activity: typeof entry.activity === 'string' && entry.activity.trim() ? entry.activity.trim() : fb.activity,
        recommendedAction:
          typeof entry.recommendedAction === 'string' && entry.recommendedAction.trim()
            ? entry.recommendedAction.trim()
            : fb.recommendedAction,
        locationType: loc,
        riskScore: risk,
        scientificRationale:
          typeof entry.scientificRationale === 'string' && entry.scientificRationale.trim()
            ? entry.scientificRationale.trim()
            : fb.scientificRationale,
        impactMetric:
          typeof entry.impactMetric === 'string' && entry.impactMetric.trim()
            ? entry.impactMetric.trim()
            : fb.impactMetric,
      };
    });

  return items.length > 0 ? items : fallbackSchedule;
}

export default async function handler(req: ServerlessRequest, res?: ExpressLikeResponse): Promise<Response | void> {
  const sendJson = (status: number, data: unknown, extraHeaders: Record<string, string> = {}): Response | void => {
    if (res && typeof res.status === 'function') {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
      res.setHeader('Content-Security-Policy', "default-src 'self'");
      res.setHeader('Access-Control-Allow-Origin', '*');
      for (const [k, v] of Object.entries(extraHeaders)) {
        res.setHeader(k, v);
      }
      res.status(status).json(data);
      return;
    }
    return new Response(JSON.stringify(data), {
      status,
      headers: {
        'Content-Type': 'application/json',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'Content-Security-Policy': "default-src 'self'",
        'Access-Control-Allow-Origin': '*',
        ...extraHeaders,
      },
    });
  };

  const method = req.method || (req.headers ? 'GET' : 'POST');
  if (method === 'OPTIONS') {
    if (res && typeof res.status === 'function') {
      res.status(200).end();
      return;
    }
    return new Response(null, { status: 200, headers: { 'Access-Control-Allow-Origin': '*' } });
  }

  let body: unknown = req.body;
  if (!body && typeof req.json === 'function') {
    try {
      body = await req.json();
    } catch {
      body = {};
    }
  } else if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      body = {};
    }
  }

  const typedBody = (body as RoutineRequestBody) || {};
  const persona: VulnerabilityPersona = {
    ...DEFAULT_PERSONA,
    ...typedBody.persona,
  };
  const zone: UrbanZone = {
    ...DEFAULT_ZONE,
    ...typedBody.zone,
    pollutants: {
      ...DEFAULT_ZONE.pollutants,
      ...typedBody.zone?.pollutants,
    },
    inversion: {
      ...DEFAULT_ZONE.inversion,
      ...typedBody.zone?.inversion,
    },
  };
  const language = typedBody.language || 'en';
  const customContext = typeof typedBody.customContext === 'string' ? typedBody.customContext.slice(0, 300).trim() : '';
  const forceRefresh = Boolean(typedBody.forceRefresh);

  const deterministic = buildFallbackPlan(persona, zone);

  const cKey = hashObj({
    p: persona.id,
    z: zone.zoneId,
    a: zone.aqi,
    l: language,
    c: customContext,
  });

  if (!forceRefresh) {
    const cached = cache.get(cKey);
    if (cached && Date.now() - cached.time < 300000) {
      return sendJson(200, cached.data);
    }
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'your_gemini_api_key_here') {
    return sendJson(200, deterministic, { 'X-Inference-Status': 'fallback:no-api-key' });
  }

  try {
    const ai = new GoogleGenerativeAI(apiKey);
    const prompt = `You are AeroGuard AI, an expert clinical environmental pulmonologist and boundary-layer atmospheric physicist.
Generate a personalized 5-block daily routine plan for an urban resident based on live telemetry:

ZONE TELEMETRY:
- Location: ${zone.name} (${zone.city})
- AQI: ${zone.aqi} (${zone.severity})
- Pollutants: PM2.5=${zone.pollutants.pm25} µg/m³, PM10=${zone.pollutants.pm10} µg/m³, NO2=${zone.pollutants.no2} µg/m³, O3=${zone.pollutants.o3} µg/m³
- Thermal Inversion: Active=${zone.inversion.isInversionActive}, Lapse Rate=+${zone.inversion.lapseRate}°C/100m, Mixing Layer Height=${zone.inversion.boundaryLayerHeight}m

PERSONA PROFILE:
- Group: ${persona.label} (${persona.category})
- Minute Ventilation (VE): ${persona.respiratoryMinuteVol} L/min
- Risk Threshold AQI: ${persona.highRiskThresholdAQI}
- Clinical Vulnerability: ${persona.clinicalNote}

${customContext ? `USER CUSTOM ACTIVITIES / NOTES TO INCORPORATE:\n"${customContext}"\n` : ''}TARGET LANGUAGE CODE: ${language}

Return ONLY a valid JSON object matching this exact schema:
{
  "advisoryHeadline": "Concise urgent advisory headline mentioning persona and zone",
  "safeOutdoorWindow": "Exact optimal solar dispersion window (e.g. 1:15 PM - 3:15 PM)",
  "biomedicalSummary": "2-3 sentence clinical explanation referencing alveolar particulate deposition, minute ventilation VE, and thermal inversion physics",
  "modeledInhaledDoseAvoidedUg": 220,
  "hourlySchedule": [
    {
      "timeSlot": "07:00 AM - 09:00 AM",
      "activity": "Specific activity title",
      "recommendedAction": "Concrete protective action tailored to persona, AQI, and any custom user activities",
      "locationType": "indoor",
      "riskScore": "prohibited",
      "scientificRationale": "Specific atmospheric & physiological reason",
      "impactMetric": "Quantified µg PM2.5 or % reduction avoided"
    }
  ]
}
Requirements:
- Generate 5 chronological hourlySchedule blocks covering morning, midday, afternoon, evening, and night.
- locationType MUST be one of: "indoor", "outdoor", "transit".
- riskScore MUST be one of: "low", "moderate", "high", "prohibited".
- Write all text values in the language specified by "${language}" ("en"=English, "hi"=Hindi, "es"=Spanish).`;

    const modelsToTry = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'];
    let lastErr: unknown = null;
    let modelUsed = 'gemini-2.5-flash';
    let text = '';

    for (const modelName of modelsToTry) {
      try {
        const model = ai.getGenerativeModel({ model: modelName });
        const response = await model.generateContent(prompt);
        text = response.response.text().trim();
        modelUsed = modelName;
        if (text) break;
      } catch (innerErr) {
        lastErr = innerErr;
      }
    }

    if (!text) {
      throw lastErr || new Error('Empty response from Gemini models');
    }

    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
      const livePlan: GenAIRoutinePlan = {
        personaId: persona.id,
        zoneId: zone.zoneId,
        currentAqi: zone.aqi,
        advisoryHeadline:
          typeof parsed.advisoryHeadline === 'string' && parsed.advisoryHeadline.trim()
            ? parsed.advisoryHeadline.trim()
            : deterministic.advisoryHeadline,
        safeOutdoorWindow:
          typeof parsed.safeOutdoorWindow === 'string' && parsed.safeOutdoorWindow.trim()
            ? parsed.safeOutdoorWindow.trim()
            : deterministic.safeOutdoorWindow,
        hourlySchedule: normalizeSchedule(parsed.hourlySchedule, deterministic.hourlySchedule),
        biomedicalSummary:
          typeof parsed.biomedicalSummary === 'string' && parsed.biomedicalSummary.trim()
            ? parsed.biomedicalSummary.trim()
            : deterministic.biomedicalSummary,
        modeledInhaledDoseAvoidedUg:
          typeof parsed.modeledInhaledDoseAvoidedUg === 'number' && parsed.modeledInhaledDoseAvoidedUg > 0
            ? Math.round(parsed.modeledInhaledDoseAvoidedUg)
            : deterministic.modeledInhaledDoseAvoidedUg,
        generatedAt: new Date().toISOString(),
        source: 'gemini-live',
      };
      cache.set(cKey, { data: livePlan, time: Date.now() });
      return sendJson(200, livePlan, { 'X-Inference-Status': `gemini-live:${modelUsed}` });
    }
    return sendJson(200, deterministic, { 'X-Inference-Status': 'fallback:no-json-match' });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : 'unknown-error';
    const msg = rawMsg.replace(/https:\/\/[^\s]+/g, '[gemini-api]').replace(/[\r\n]/g, ' ').slice(0, 180);
    return sendJson(200, deterministic, { 'X-Inference-Status': `fallback:error:${msg}` });
  }
}
