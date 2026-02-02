import { createAgent } from '@lucid-agents/core';
import { http } from '@lucid-agents/http';
import { createAgentApp } from '@lucid-agents/hono';
import { payments, paymentsFromEnv } from '@lucid-agents/payments';
import { analytics, getSummary, getAllTransactions, exportToCSV } from '@lucid-agents/analytics';
import { z } from 'zod';

const agent = await createAgent({
  name: 'space-launch-agent',
  version: '1.0.0',
  description: 'Real-time space launch data aggregating SpaceX API and Launch Library 2. Track upcoming launches, search by provider, compare missions.',
})
  .use(http())
  .use(payments({ config: paymentsFromEnv() }))
  .use(analytics())
  .build();

const { app, addEntrypoint } = await createAgentApp(agent);

// === HELPER: Fetch JSON with error handling ===
async function fetchJSON(url: string, timeout = 15000): Promise<any> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`API error: ${response.status}`);
    return response.json();
  } finally {
    clearTimeout(timeoutId);
  }
}

// Launch Library 2 base URL
const LL2_BASE = 'https://lldev.thespacedevs.com/2.2.0';

// === FREE ENDPOINT: Overview ===
addEntrypoint({
  key: 'overview',
  description: 'Free overview of next 5 upcoming space launches from Launch Library 2',
  input: z.object({}),
  price: '0.0001',
  handler: async () => {
    const data = await fetchJSON(`${LL2_BASE}/launch/upcoming/?limit=5&mode=list`);
    const launches = data.results.map((l: any) => ({
      id: l.id,
      name: l.name,
      status: l.status?.name,
      net: l.net,
      provider: l.launch_service_provider?.name,
      rocket: l.rocket?.configuration?.name,
      pad: l.pad?.name,
      location: l.pad?.location?.name,
    }));
    return {
      output: {
        totalUpcoming: data.count,
        nextLaunches: launches,
        fetchedAt: new Date().toISOString(),
        dataSource: 'Launch Library 2 (live)',
      },
    };
  },
});

// === PAID ENDPOINT 1 ($0.001): Launch details by ID ===
addEntrypoint({
  key: 'launch-details',
  description: 'Get detailed information about a specific launch by ID',
  input: z.object({ launchId: z.string().describe('Launch UUID from Launch Library 2') }),
  price: '0.001',
  handler: async (ctx) => {
    const data = await fetchJSON(`${LL2_BASE}/launch/${ctx.input.launchId}/`);
    return {
      output: {
        id: data.id,
        name: data.name,
        status: data.status,
        net: data.net,
        windowStart: data.window_start,
        windowEnd: data.window_end,
        probability: data.probability,
        holdreason: data.holdreason,
        failreason: data.failreason,
        rocket: {
          name: data.rocket?.configuration?.full_name,
          family: data.rocket?.configuration?.family,
          variant: data.rocket?.configuration?.variant,
        },
        mission: data.mission ? {
          name: data.mission.name,
          description: data.mission.description,
          type: data.mission.type,
          orbit: data.mission.orbit?.name,
        } : null,
        pad: {
          name: data.pad?.name,
          location: data.pad?.location?.name,
          country: data.pad?.location?.country_code,
        },
        provider: {
          name: data.launch_service_provider?.name,
          type: data.launch_service_provider?.type,
          country: data.launch_service_provider?.country_code,
        },
        webcast: data.vidURLs?.[0]?.url,
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 2 ($0.002): Search by date range ===
addEntrypoint({
  key: 'search-by-date',
  description: 'Search launches within a date range (ISO dates)',
  input: z.object({
    startDate: z.string().describe('Start date in ISO format (YYYY-MM-DD)'),
    endDate: z.string().describe('End date in ISO format (YYYY-MM-DD)'),
    limit: z.number().optional().default(20),
  }),
  price: '0.002',
  handler: async (ctx) => {
    const url = `${LL2_BASE}/launch/?net__gte=${ctx.input.startDate}&net__lte=${ctx.input.endDate}&limit=${ctx.input.limit}&mode=list`;
    const data = await fetchJSON(url);
    const launches = data.results.map((l: any) => ({
      id: l.id,
      name: l.name,
      net: l.net,
      status: l.status?.name,
      provider: l.launch_service_provider?.name,
      rocket: l.rocket?.configuration?.name,
      location: l.pad?.location?.name,
    }));
    return {
      output: {
        totalFound: data.count,
        returned: launches.length,
        launches,
        dateRange: { start: ctx.input.startDate, end: ctx.input.endDate },
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 3 ($0.002): Launches by provider ===
addEntrypoint({
  key: 'by-provider',
  description: 'Get upcoming launches by launch provider (SpaceX, Rocket Lab, ULA, etc.)',
  input: z.object({
    provider: z.string().describe('Provider name to search (e.g., "SpaceX", "Rocket Lab", "ULA")'),
    limit: z.number().optional().default(10),
  }),
  price: '0.002',
  handler: async (ctx) => {
    const url = `${LL2_BASE}/launch/upcoming/?search=${encodeURIComponent(ctx.input.provider)}&limit=${ctx.input.limit}&mode=list`;
    const data = await fetchJSON(url);
    const launches = data.results.map((l: any) => ({
      id: l.id,
      name: l.name,
      net: l.net,
      status: l.status?.name,
      provider: l.launch_service_provider?.name,
      rocket: l.rocket?.configuration?.name,
      pad: l.pad?.name,
    }));
    return {
      output: {
        provider: ctx.input.provider,
        totalFound: data.count,
        launches,
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 4 ($0.003): Compare launches ===
addEntrypoint({
  key: 'compare',
  description: 'Compare multiple launches by their IDs',
  input: z.object({
    launchIds: z.array(z.string()).min(2).max(5).describe('Array of launch IDs to compare'),
  }),
  price: '0.003',
  handler: async (ctx) => {
    const results = await Promise.all(
      ctx.input.launchIds.map(async (id) => {
        try {
          const data = await fetchJSON(`${LL2_BASE}/launch/${id}/`);
          return {
            id: data.id,
            name: data.name,
            net: data.net,
            status: data.status?.name,
            provider: data.launch_service_provider?.name,
            rocket: data.rocket?.configuration?.full_name,
            mission: data.mission?.name,
            orbit: data.mission?.orbit?.name,
            pad: data.pad?.name,
            location: data.pad?.location?.name,
          };
        } catch (e) {
          return { id, error: 'Failed to fetch' };
        }
      })
    );
    return {
      output: {
        compared: results.length,
        launches: results,
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 5 ($0.005): Full report ===
addEntrypoint({
  key: 'full-report',
  description: 'Comprehensive report: upcoming launches with rocket specs, pad locations, and mission details',
  input: z.object({
    limit: z.number().optional().default(10),
    includeSpaceX: z.boolean().optional().default(true).describe('Include SpaceX-specific data'),
  }),
  price: '0.005',
  handler: async (ctx) => {
    // Fetch from Launch Library 2
    const ll2Data = await fetchJSON(`${LL2_BASE}/launch/upcoming/?limit=${ctx.input.limit}&mode=detailed`);
    
    // Optionally fetch SpaceX data
    let spacexData: any[] = [];
    if (ctx.input.includeSpaceX) {
      try {
        spacexData = await fetchJSON('https://api.spacexdata.com/v4/launches/upcoming');
      } catch (e) {
        // SpaceX API might be down, continue without it
      }
    }

    const launches = ll2Data.results.map((l: any) => {
      const spacexMatch = spacexData.find(
        (sx: any) => sx.name?.toLowerCase().includes(l.mission?.name?.toLowerCase() || '')
      );
      
      return {
        id: l.id,
        name: l.name,
        status: {
          name: l.status?.name,
          description: l.status?.description,
        },
        net: l.net,
        windowStart: l.window_start,
        windowEnd: l.window_end,
        probability: l.probability,
        rocket: {
          name: l.rocket?.configuration?.full_name,
          family: l.rocket?.configuration?.family,
          variant: l.rocket?.configuration?.variant,
          height: l.rocket?.configuration?.length,
          diameter: l.rocket?.configuration?.diameter,
          leoCapacity: l.rocket?.configuration?.leo_capacity,
          gtoCapacity: l.rocket?.configuration?.gto_capacity,
          launchCost: l.rocket?.configuration?.launch_cost,
          successRate: l.rocket?.configuration?.successful_launches 
            ? Math.round((l.rocket.configuration.successful_launches / (l.rocket.configuration.successful_launches + (l.rocket.configuration.failed_launches || 0))) * 100) + '%'
            : null,
        },
        mission: l.mission ? {
          name: l.mission.name,
          description: l.mission.description,
          type: l.mission.type,
          orbit: l.mission.orbit?.name,
          orbitAbbrev: l.mission.orbit?.abbrev,
        } : null,
        pad: {
          name: l.pad?.name,
          latitude: l.pad?.latitude,
          longitude: l.pad?.longitude,
          location: l.pad?.location?.name,
          country: l.pad?.location?.country_code,
          totalLaunches: l.pad?.total_launch_count,
        },
        provider: {
          name: l.launch_service_provider?.name,
          type: l.launch_service_provider?.type,
          country: l.launch_service_provider?.country_code,
          foundingYear: l.launch_service_provider?.founding_year,
          totalLaunches: l.launch_service_provider?.total_launch_count,
          successfulLaunches: l.launch_service_provider?.successful_launches,
        },
        webcast: l.vidURLs?.[0]?.url,
        spacexExtras: spacexMatch ? {
          flightNumber: spacexMatch.flight_number,
          webcastYouTube: spacexMatch.links?.webcast,
          reusedFairings: spacexMatch.fairings?.reused,
        } : null,
      };
    });

    return {
      output: {
        totalUpcoming: ll2Data.count,
        returned: launches.length,
        launches,
        sources: ['Launch Library 2', ...(spacexData.length > 0 ? ['SpaceX API'] : [])],
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === ANALYTICS ENDPOINTS (FREE) ===
addEntrypoint({
  key: 'analytics',
  description: 'Payment analytics summary',
  input: z.object({
    windowMs: z.number().optional().describe('Time window in ms'),
  }),
  price: '0.0001',
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { error: 'Analytics not available', payments: [] } };
    }
    const summary = await getSummary(tracker, ctx.input.windowMs);
    return {
      output: {
        ...summary,
        outgoingTotal: summary.outgoingTotal.toString(),
        incomingTotal: summary.incomingTotal.toString(),
        netTotal: summary.netTotal.toString(),
      },
    };
  },
});

addEntrypoint({
  key: 'analytics-transactions',
  description: 'Recent payment transactions',
  input: z.object({
    windowMs: z.number().optional(),
    limit: z.number().optional().default(50),
  }),
  price: '0.0001',
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { transactions: [] } };
    }
    const txs = await getAllTransactions(tracker, ctx.input.windowMs);
    return { output: { transactions: txs.slice(0, ctx.input.limit) } };
  },
});

addEntrypoint({
  key: 'analytics-csv',
  description: 'Export payment data as CSV',
  input: z.object({ windowMs: z.number().optional() }),
  price: '0.0001',
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { csv: '' } };
    }
    const csv = await exportToCSV(tracker, ctx.input.windowMs);
    return { output: { csv } };
  },
});

// === Serve icon ===
app.get('/icon.png', async (c) => {
  try {
    const icon = await Bun.file('./icon.png').arrayBuffer();
    return new Response(icon, { headers: { 'Content-Type': 'image/png' } });
  } catch {
    return c.text('Icon not found', 404);
  }
});

// === ERC-8004 Registration File ===
app.get('/.well-known/erc8004.json', (c) => {
  const baseUrl = process.env.BASE_URL || 'https://space-launch-agent-production.up.railway.app';
  return c.json({
    type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
    name: 'space-launch-agent',
    description: 'Real-time space launch data. 1 free + 5 paid endpoints via x402. Track launches, search by date/provider, compare missions.',
    image: `${baseUrl}/icon.png`,
    services: [
      { name: 'web', endpoint: baseUrl },
      { name: 'A2A', endpoint: `${baseUrl}/.well-known/agent.json`, version: '0.3.0' },
    ],
    x402Support: true,
    active: true,
    registrations: [],
    supportedTrust: ['reputation'],
  });
});

const port = Number(process.env.PORT ?? 3000);
console.log(`🚀 Space Launch Agent running on port ${port}`);

export default { port, fetch: app.fetch };
