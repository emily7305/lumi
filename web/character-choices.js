// The choices in Roleplay's character form (New, or Edit character). Change the lists here, save, and reload Lumi.
//
// - Add, rename or remove words freely. Text goes in 'quotes', with a comma after each one.
// - The words are what the model reads, so use words that describe a person.
// - A character who already has a word you remove keeps it.
// - Every list also has room for your own words in the form, so a rare choice doesn't need to be here.
window.CHARACTER_CHOICES = {
  // ---- Step 1, Appearance: lists to choose from. One list per label.
  lists: {
    'look.gender': { 'Gender': ['female', 'male', 'nonbinary'] },
    'look.hair': {
      'Hair colour': ['black', 'dark brown', 'brown', 'auburn', 'red', 'blonde', 'silver', 'white', 'pink', 'lavender', 'blue', 'green'],
      'Hair length': ['bald', 'very short', 'short', 'shoulder length', 'long', 'very long'],
      'Hair style': ['straight', 'wavy', 'curly', 'coily', 'ponytail', 'twintails', 'braids', 'bun'],
    },
    'look.eyes': { 'Eyes': ['brown', 'hazel', 'amber', 'green', 'blue', 'grey', 'violet', 'red', 'pink'] },
    'look.outfit': { 'Usual outfit': ['casual clothes', 'smart clothes', 'a hoodie and jeans', 'a knit sweater', 'a long coat', 'a suit', 'a dress',
      'a work uniform', 'sportswear', 'traditional clothing', 'fantasy robes', 'light armour'] },
    // Step 2
    'who.relationship': { 'Relationship to you': ['Stranger', 'New acquaintance', 'Friend', 'Best friend', 'Rival', 'Partner in crime', 'Mentor', 'Student',
      'Coworker', 'Roommate', 'Lover', 'Ex', 'Sworn enemy', 'Family'] },
  },
  // Older words that count as one of the words above, so characters saved with them show the right choice.
  sameAs: { woman: 'female', man: 'male' },
  // ---- Step 2, Personality: buttons, any number of them
  buttons: {
    'who.traits': ['Warm', 'Cold', 'Kind', 'Cheerful', 'Calm', 'Hot-headed', 'Confident', 'Anxious', 'Patient', 'Reckless', 'Curious', 'Loyal', 'Witty',
      'Sarcastic', 'Mischievous', 'Mysterious', 'Romantic', 'Protective', 'Brave', 'Stubborn', 'Proud', 'Cunning', 'Dreamy', 'Clumsy'],
    'who.speechStyle': ['Formal', 'Casual', 'Few words', 'Talkative', 'Soft-spoken', 'Loud', 'Polite', 'Teasing', 'Poetic', 'Uses slang', 'Old-fashioned'],
  },
  // Choosing one of a pair turns the other off.
  opposites: [['Warm', 'Cold'], ['Calm', 'Hot-headed'], ['Calm', 'Anxious'], ['Confident', 'Anxious'], ['Patient', 'Reckless'],
    ['Formal', 'Casual'], ['Formal', 'Uses slang'], ['Few words', 'Talkative'], ['Soft-spoken', 'Loud']],
  // ---- Step 2, sliders: five positions each. The middle one is always "No preference" and tells the model nothing.
  sliders: {
    'who.temper.social': ['very reserved', 'reserved', 'outgoing', 'very outgoing'],
    'who.temper.mood': ['very serious', 'serious', 'playful', 'very playful'],
    'who.temper.tact': ['very blunt', 'blunt', 'gentle', 'very gentle'],
  },
};
