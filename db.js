require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

async function testConnection() {
  const { data, error } = await supabase
    .from('subscriptions')
    .select('phone')
    .limit(1);

  if (error) {
    console.error('Supabase error:', error.message);
    process.exit(1);
  }
  console.log('Supabase OK. Rows sample:', data.length);
}

if (require.main === module) {
  testConnection();
}

module.exports = { supabase };
