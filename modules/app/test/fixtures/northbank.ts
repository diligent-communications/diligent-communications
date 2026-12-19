// Fictional Thursday at 6:50 a.m., in the site's UTC−08:00 time zone.
export function northbankMorning(now = new Date()): number {
  const morning = new Date(now);
  const daysSinceThursday = (morning.getUTCDay() + 3) % 7;
  morning.setUTCDate(morning.getUTCDate() - daysSinceThursday);
  morning.setUTCHours(14, 50, 0, 0);
  return morning.getTime() > now.getTime() ? morning.getTime() - 7 * 86_400_000 : morning.getTime();
}

export const northbankMailboxAddress = 'office@northbank-workshop.example';

export const northbankMissingSource = {
  message: 'northbankmissing', link: 'northbankmissinglink',
  quote: 'Fictional link whose original record is missing.', sender: 'Workshop archive',
};

export const northbank = {
  mailbox: 'Workshop office',
  line: 'Workshop site line',
  contact: { name: 'Alex Nolan', email: 'alex.nolan@northbank-workshop.example', sameNameEmail: 'alex.nolan@workshop-archive.example' },
  issue: { repository_id: 994, number: 25, id: 'I_synthetic_25', title: 'Northbank Workshop slab pour' },
  mail: [
    {
      id: 'northbank-concrete', matter: 'pour', minutesAgo: 9,
      sender: 'Concrete dispatch', address: 'dispatch@concrete.example', subject: 'Northbank slab truck slots',
      body: 'The first truck for the Northbank Workshop slab is booked for 8:00 Thursday. We can offer a 10:00 slot, but it is only available until 7:15. If the 8:00 booking stays unchanged and the truck has to wait on site, the standby charge is $1,800. Let dispatch know if you want us to hold 10:00. The original booking is still in place.',
      quote: 'We can offer a 10:00 slot, but it is only available until 7:15.',
    },
    {
      id: 'northbank-steel', matter: 'steel', minutesAgo: 8,
      sender: 'Steel delivery desk', address: 'deliveries@steel.example', subject: 'Which gate for the 7:30 steel delivery?',
      body: 'The steel truck for Northbank Workshop is due at 7:30 Thursday. Tell us which gate to use before the driver turns in. The north gate has room for the flatbed. The east gate is shared with traffic and needs a spotter.',
      quote: 'Tell us which gate to use before the driver turns in.',
    },
    {
      id: 'northbank-change', matter: 'change', minutesAgo: 7,
      sender: 'Project coordinator', address: 'changes@workshop.example', subject: 'Change order price due at 9:30',
      body: 'Please send the price for the added trench drain by 9:30 Thursday. Include the drain assembly and installation labor. We need the number for the change order review.',
      quote: 'Please send the price for the added trench drain by 9:30 Thursday.',
    },
  ],
  text: {
    id: 'northbank-crew', matter: 'pour', minutesAgo: 4,
    sender: 'Site lead', number: '+12025550142',
    body: 'Pump and crew can stay through noon if we get a decision by 7:20. Please confirm after dispatch holds the slot. We will stay off the slab until inspection clears it.',
    quote: 'Pump and crew can stay through noon if we get a decision by 7:20.',
  },
  voicemail: {
    id: 'northbank-inspection', matter: 'pour', minutesAgo: 1,
    sender: 'Inspector', number: '+12025550164',
    body: 'This is the inspector for the Northbank Workshop slab. I am moving the inspection to 9:00 Thursday. Approval is still pending. Please wait for clearance before pouring.',
    quote: 'I am moving the inspection to 9:00 Thursday. Approval is still pending.',
  },
  matters: {
    pour: {
      title: 'Save the Northbank slab pour', lane: 'work', kind: 'do', timing: 'by 7:15', owed_by: 'you',
      next_action: 'Ask dispatch to hold the 10:00 slot before 7:15',
      summary: 'The first truck is booked for 8:00. Dispatch can offer 10:00 until 7:15. Leaving the original booking unchanged risks a $1,800 standby charge. The pump and crew can stay until noon if they hear by 7:20. Inspection moved to 9:00 and clearance is pending. Ask dispatch to hold 10:00, then confirm the plan with the crew and wait for inspection clearance before pouring.',
      latest_update: 'The inspector moved the visit to 9:00. Clearance is pending.',
    },
    steel: {
      title: 'Assign a gate for the steel truck', lane: 'work', kind: 'do', timing: 'by 7:30', owed_by: 'you',
      next_action: 'Give the delivery desk the gate assignment',
    },
    change: {
      title: 'Price the trench drain change order', lane: 'work', kind: 'do', timing: 'by 9:30', owed_by: 'you',
      next_action: 'Price the drain assembly and installation labor',
    },
  },
} as const;
