import { NextResponse } from 'next/server';
import { getAuthenticatedUser, adminSupabase } from '@/lib/auth-server';
import { invalidateBranchInventoryCache } from '@/lib/redis';
import { getSriLankaDate } from '@/lib/date-utils';
import { recordAuditLog } from '@/lib/audit-logger';
import { getBranchName, getBranchSearchTerms, isSameNumericBill, normalizeBranchId, stripBranchPrefix } from '@/lib/branch-mapping';
import { buildInterestPaymentSms, getSmsGatewayConfig, resolvePawnCustomerContact, sendFreeSms, SendSmsResult } from '@/lib/sms';
export const dynamic = 'force-dynamic';

// GET: Fetch interest records for a specific bill, branch, item, or all bills
export async function GET(req: Request) {
  try {
    const session = await getAuthenticatedUser(req);
    if (!session) {
      return NextResponse.json({ error: 'Unauthorized. Please log in.' }, { status: 401 });
    }
    const { searchParams } = new URL(req.url);
    const billNo = searchParams.get('bill_no');
    const branch = searchParams.get('branch');
    const itemId = searchParams.get('item_id');

    const userBranch = session.branchId ? normalizeBranchId(session.branchId) : '';
    const isHead = session.role === 'ADMIN' || session.role === 'AUDITOR' || userBranch === 'HQ' || userBranch === 'ALL' || !userBranch;
    const requestedBranch = branch && branch.trim().toUpperCase() !== 'ALL' && branch.trim().toUpperCase() !== 'OLD'
      ? normalizeBranchId(branch)
      : '';
    const scopedBranch = !isHead ? userBranch : requestedBranch;
    const branchTerms = scopedBranch ? getBranchSearchTerms(scopedBranch) : null;
    const cleanBillParam = billNo ? stripBranchPrefix(billNo).trim() : '';

    let records: any[] = [];
    let supabaseFailed = false;

    if (adminSupabase) {
      try {
        let page = 0;
        const pageSize = 1000;
        while (true) {
          let query = adminSupabase
            .from('stock_interests')
            .select('*')
            .order('date', { ascending: false })
            .order('created_at', { ascending: false })
            .range(page * pageSize, (page + 1) * pageSize - 1);

          if (cleanBillParam) {
            const rawBill = billNo!.trim();
            if (rawBill !== cleanBillParam) {
              query = query.in('bill_no', [rawBill, cleanBillParam]);
            } else {
              query = query.eq('bill_no', cleanBillParam);
            }
          }
          if (itemId) {
            query = query.eq('item_id', itemId);
          }
          if (branchTerms) {
            query = query.in('branch', branchTerms);
          }

          const { data, error } = await query;
          if (error) {
            supabaseFailed = true;
            break;
          }
          if (!data || data.length === 0) break;
          records.push(...data);
          if (data.length < pageSize) break;
          page++;
        }
      } catch (e) {
        supabaseFailed = true;
      }

      // Cloud Fallback ONLY if querying stock_interests errored (never resurrect deleted rows when table query succeeded cleanly)
      if (supabaseFailed) {
        try {
          let auditQuery = adminSupabase
            .from('audit_logs')
            .select('details')
            .eq('action', 'RECORD_STOCK_INTEREST')
            .order('created_at', { ascending: false });

          if (branchTerms) {
            auditQuery = auditQuery.in('branch_id', branchTerms);
          }

          const { data: auditData } = await auditQuery;
          if (auditData && Array.isArray(auditData) && auditData.length > 0) {
            let extracted = auditData.map((a: any) => a.details).filter(Boolean);
            if (cleanBillParam) {
              extracted = extracted.filter((r: any) =>
                stripBranchPrefix(r.bill_no || '').trim().toUpperCase() === cleanBillParam.toUpperCase()
              );
            }
            if (itemId) {
              extracted = extracted.filter((r: any) => !r.item_id || r.item_id === itemId);
            }
            // Deduplicate by ID
            const seen = new Set();
            const deduplicated = extracted.filter((r: any) => {
              if (r && r.id && !seen.has(r.id)) {
                seen.add(r.id);
                return true;
              }
              return false;
            });
            if (deduplicated.length > 0) {
              records = deduplicated;
              supabaseFailed = false;
            }
          }
        } catch (auditErr) {
          console.warn('[Audit logs fallback read error]:', auditErr);
        }
      }
    } else {
      supabaseFailed = true;
    }

    return NextResponse.json({ data: records || [] });
  } catch (err: any) {
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 });
  }
}

// POST: Add a new interest record
export async function POST(req: Request) {
  try {
    const session = await getAuthenticatedUser(req);
    if (!session) {
      return NextResponse.json({ error: 'Unauthorized. Please log in.' }, { status: 401 });
    }
    if (session.role === 'AUDITOR') {
      return NextResponse.json({ error: 'Forbidden. Auditors cannot record stock interest.' }, { status: 403 });
    }
    const body = await req.json();
    const { bill_no, item_id, date, interest_value, branch, notes } = body;

    const effectiveDate = String(date || getSriLankaDate()).trim();
    if (!bill_no || !effectiveDate || interest_value === undefined || interest_value === null || !branch) {
      return NextResponse.json({ error: 'Missing required fields: bill_no, date, interest_value, branch' }, { status: 400 });
    }

    const numericValue = parseFloat(interest_value);
    if (isNaN(numericValue) || numericValue <= 0) {
      return NextResponse.json({ error: 'Invalid interest_value' }, { status: 400 });
    }

    const cleanBranch = normalizeBranchId(String(branch).trim().toUpperCase());
    if (!cleanBranch || cleanBranch === 'ALL' || cleanBranch === 'OLD') {
      return NextResponse.json({ error: 'Please select a valid branch before recording stock interest.' }, { status: 400 });
    }
    const userBranch = session.branchId ? normalizeBranchId(session.branchId) : '';
    const isHead = session.role === 'ADMIN' || userBranch === 'HQ' || userBranch === 'ALL' || !userBranch;
    if (!isHead && userBranch !== cleanBranch) {
      return NextResponse.json({
        error: `Forbidden. You can only record stock interest for branch (${userBranch}).`
      }, { status: 403 });
    }
    const cleanBillNo = stripBranchPrefix(String(bill_no)).trim() || String(bill_no).trim();
    const id = 'si_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
    const payload: any = {
      id: id,
      bill_no: cleanBillNo,
      date: effectiveDate,
      interest_value: numericValue,
      branch: cleanBranch,
      notes: notes || '',
      created_at: new Date().toISOString()
    };
    if (item_id) {
      payload.item_id = item_id;
    }

    let insertedData: any = payload;
    let savedToSupabase = false;
    const supabaseError: string | null = null;
    let smsResult: SendSmsResult | null = null;

    if (adminSupabase) {
      try {
        // Prevent duplicate interest entries during offline tablet auto-sync
        const branchTerms = getBranchSearchTerms(cleanBranch);
        const { data: existingRecords } = await adminSupabase
          .from('stock_interests')
          .select('*')
          .eq('date', effectiveDate)
          .in('branch', branchTerms);

        const normCleanBill = cleanBillNo.toUpperCase().replace(/\s+/g, ' ');
        const dup = (existingRecords || []).find((r: any) =>
          stripBranchPrefix(r.bill_no || '').trim().toUpperCase().replace(/\s+/g, ' ') === normCleanBill &&
          parseFloat(r.interest_value) === numericValue
        );

        if (dup) {
          return NextResponse.json({ 
            success: true, 
            data: dup, 
            savedToSupabase: true,
            isDuplicate: true 
          });
        }

        const { data, error } = await adminSupabase
          .from('stock_interests')
          .insert([payload])
          .select()
          .single();

        if (error) {
          console.error('[Supabase stock_interests insert error]:', error.message);
          return NextResponse.json({ 
            error: `Failed to record stock interest in database: ${error.message}` 
          }, { status: 500 });
        }

        if (data) {
          insertedData = data;
          savedToSupabase = true;
        }

        // Record into audit_logs for permanent activity tracking
        await recordAuditLog(session, {
          action: 'RECORD_STOCK_INTEREST',
          resource: `Stock Item Interest: Bill #${payload.bill_no}`,
          branchId: cleanBranch,
          details: insertedData
        });

        // Record Transaction and General Ledger Double-Entry (strictly branch-scoped)
        let matchedPawn: any = null;
        try {
          let clientId: string | null = null;
          if (item_id) {
            const { data: pawnMatch } = await adminSupabase
              .from('pawns')
              .select('id, client_id, bill_no, branch_id, client:clients(id, phone, first_name, last_name, national_id)')
              .eq('id', item_id)
              .maybeSingle();
            if (pawnMatch) {
              matchedPawn = pawnMatch;
              if (pawnMatch.client_id) clientId = pawnMatch.client_id;
            }
          }
          if (!matchedPawn && payload.bill_no) {
            const cleanBill = stripBranchPrefix(payload.bill_no);
            const branchTerms = getBranchSearchTerms(cleanBranch);
            const { data: candidatePawns } = await adminSupabase
              .from('pawns')
              .select('id, client_id, bill_no, branch_id, client:clients(id, phone, first_name, last_name, national_id)')
              .in('branch_id', branchTerms)
              .ilike('bill_no', `%${cleanBill}%`)
              .limit(20);
            matchedPawn = (candidatePawns || []).find((p: any) =>
              normalizeBranchId(p.branch_id) === cleanBranch && isSameNumericBill(p.bill_no, payload.bill_no)
            ) || null;
            if (matchedPawn?.client_id) clientId = matchedPawn.client_id;
          }

          // Fallback: If no client_id from pawn, attempt lookup from stock_customers / clients by branch & bill
          if (!clientId && cleanBranch) {
            try {
              const branchTerms = getBranchSearchTerms(cleanBranch);
              const { data: scList } = await adminSupabase
                .from('stock_customers')
                .select('nic, branch_id, bill_numbers')
                .in('branch_id', branchTerms)
                .limit(200);
              const foundSc = (scList || []).find((sc: any) => {
                const bStr = String(sc.bill_numbers || '');
                return bStr.split(',').some((b: string) => isSameNumericBill(b.trim(), payload.bill_no));
              });
              if (foundSc?.nic) {
                const { data: matchedClient } = await adminSupabase
                  .from('clients')
                  .select('id')
                  .eq('national_id', foundSc.nic)
                  .in('branch_id', branchTerms)
                  .maybeSingle();
                if (matchedClient?.id) clientId = matchedClient.id;
              }
            } catch (scLookupErr) {
              console.warn('[Non-fatal client fallback lookup error]:', scLookupErr);
            }
          }

          // 1. Transaction log (only if clientId exists, since client_id has NOT NULL constraint)
          if (clientId) {
            await adminSupabase.from('transaction').insert([{
              id: crypto.randomUUID(),
              client_id: clientId,
              type: 'INTEREST_PAYMENT',
              amount: numericValue,
              description: `Pawn Interest Payment: Bill #${payload.bill_no} (${cleanBranch})`,
              branch_id: cleanBranch,
              timestamp: new Date().toISOString()
            }]);
          }

          // 2. Balanced Double-Entry Journal Entry
          const jeId = `JE-AUTO-INT-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
          const dateStr = date || getSriLankaDate();
          const { error: jeErr } = await adminSupabase.from('journal_entry').insert([{
            id: jeId,
            date: dateStr,
            description: `Pawn Interest Collection - Bill #${payload.bill_no} (${cleanBranch})`,
            reference: `INT-PAY-${payload.bill_no}`,
            total_debit: numericValue,
            total_credit: numericValue,
            created_by: (session as any)?.profile?.name || session?.user?.email || 'Cashier'
          }]);

          if (!jeErr) {
            await adminSupabase.from('journal_entry_line').insert([
              {
                journal_entry_id: jeId,
                account_name: 'Vault Cash (Asset)',
                debit: numericValue,
                credit: 0
              },
              {
                journal_entry_id: jeId,
                account_name: 'Interest & Fee Income (Revenue)',
                debit: 0,
                credit: numericValue
              }
            ]);
          }
        } catch (glErr) {
          console.warn('[Non-fatal GL/Transaction warning during interest payment]:', glErr);
        }

        // Dispatch automated Interest Payment Confirmation SMS (Non-fatal, strictly branch-scoped)
        try {
          const smsConfig = await getSmsGatewayConfig();
          if (smsConfig.triggers?.onInterestPayment !== false) {
            let contactPhone = '';
            let contactName = 'Valued Customer';

            if (matchedPawn) {
              const contact = await resolvePawnCustomerContact(matchedPawn);
              contactPhone = contact.phone;
              contactName = contact.name;
            }

            if (!contactPhone) {
              const branchTerms = getBranchSearchTerms(cleanBranch);
              const { data: scRows } = await adminSupabase
                .from('stock_customers')
                .select('name, tp, branch_id, bill_numbers')
                .in('branch_id', branchTerms)
                .limit(500);
              const matchedSc = (scRows || []).find((sc: any) => {
                if (normalizeBranchId(sc.branch_id) !== cleanBranch) return false;
                const bills = typeof sc.bill_numbers === 'string'
                  ? sc.bill_numbers.split(',').map((b: string) => b.trim())
                  : (Array.isArray(sc.bill_numbers) ? sc.bill_numbers : []);
                return bills.some((b: any) => isSameNumericBill(String(b), payload.bill_no));
              });
              if (matchedSc?.tp) {
                contactPhone = String(matchedSc.tp).trim();
                if (matchedSc.name) contactName = String(matchedSc.name).trim();
              }
            }

            if (contactPhone) {
              const ticketDisplay = stripBranchPrefix(payload.bill_no) || payload.bill_no;
              const interestMsg = buildInterestPaymentSms({
                customerName: contactName,
                ticketNo: ticketDisplay,
                interestAmount: numericValue,
                dateStr: date || getSriLankaDate(),
                branchName: getBranchName(cleanBranch),
                customTemplate: smsConfig.templates?.INTEREST,
              });
              smsResult = await sendFreeSms({
                phone: contactPhone,
                message: interestMsg,
                ticketNo: ticketDisplay,
                amount: numericValue,
                type: 'INTEREST',
                branchId: cleanBranch,
                triggerKey: 'onInterestPayment',
              });
            }
          }
        } catch (smsErr) {
          console.warn('[Interest Payment SMS warning]:', smsErr);
        }
      } catch (e: any) {
        console.error('[Exception during stock_interests insert]:', e);
        return NextResponse.json({ 
          error: `Database exception: ${e?.message || 'Failed to save interest'}` 
        }, { status: 500 });
      }
    }

    // Invalidate Redis inventory cache
    try {
      await invalidateBranchInventoryCache(cleanBranch, date);
    } catch (cErr) {
      console.warn('[Cache Invalidation Warning]:', cErr);
    }

    return NextResponse.json({ 
      success: true, 
      data: insertedData, 
      savedToSupabase,
      warning: supabaseError ? `Supabase: ${supabaseError}` : undefined,
      sms: smsResult ? { status: smsResult.status, success: smsResult.success, notice: smsResult.notice, error: smsResult.error } : null,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 });
  }
}

// DELETE: Remove an interest record by ID
export async function DELETE(req: Request) {
  try {
    const session = await getAuthenticatedUser(req);
    if (!session) {
      return NextResponse.json({ error: 'Unauthorized. Please log in.' }, { status: 401 });
    }
    const { searchParams } = new URL(req.url);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json({ error: 'Missing required param: id' }, { status: 400 });
    }

    if (session.role === 'TELLER' || session.role === 'AUDITOR') {
      return NextResponse.json({ 
        error: 'Direct deletion of interest payment records is prohibited for this role. Please request Manager/Admin authorization.' 
      }, { status: 403 });
    }

    let deletedBranch = 'ALL';
    let deletedDate: string | undefined = undefined;
    if (adminSupabase) {
      const userBranch = session.branchId ? normalizeBranchId(session.branchId) : '';
      const isHead = session.role === 'ADMIN' || userBranch === 'HQ' || userBranch === 'ALL' || !userBranch;
      const { data: targetRow } = await adminSupabase
        .from('stock_interests')
        .select('id, branch, date')
        .eq('id', id)
        .maybeSingle();
      if (targetRow?.branch) {
        deletedBranch = normalizeBranchId(targetRow.branch);
        deletedDate = targetRow.date || undefined;
      }
      if (!isHead && targetRow?.branch && deletedBranch !== userBranch) {
        return NextResponse.json({
          error: `Forbidden. You cannot delete interest records belonging to branch (${targetRow.branch}).`
        }, { status: 403 });
      }

      try {
        await adminSupabase
          .from('stock_interests')
          .delete()
          .eq('id', id);
      } catch (e) {}

      // Delete from audit_logs fallback as well
      try {
        await adminSupabase
          .from('audit_logs')
          .delete()
          .eq('action', 'RECORD_STOCK_INTEREST')
          .contains('details', { id });
      } catch (e) {}
    }

    // Invalidate Redis inventory cache
    try {
      await invalidateBranchInventoryCache(deletedBranch, deletedDate);
    } catch (cErr) {
      console.warn('[Cache Invalidation Warning]:', cErr);
    }

    return NextResponse.json({ success: true, message: 'Interest record deleted' });
  } catch (err: any) {
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 });
  }
}
