import FolioCash.Properties.Examples

-- Audit every public proof. Keep its elaborated type next to the dependency report.
set_option format.width 1000000
set_option pp.fullNames true
set_option pp.explicit true

#check FolioCash.stopAtTarget
#print axioms FolioCash.stopAtTarget
#check FolioCash.rejectZeroDenominator
#print axioms FolioCash.rejectZeroDenominator
#check FolioCash.index3
#print axioms FolioCash.index3
#check FolioCash.update3
#print axioms FolioCash.update3
#check FolioCash.assetSet
#print axioms FolioCash.assetSet
#check FolioCash.assetUnchanged
#print axioms FolioCash.assetUnchanged
#check FolioCash.accountingBounds
#print axioms FolioCash.accountingBounds
#check FolioCash.checkedAddSome
#print axioms FolioCash.checkedAddSome
#check FolioCash.startExact
#print axioms FolioCash.startExact
#check FolioCash.legExact
#print axioms FolioCash.legExact
#check FolioCash.finalizeExact
#print axioms FolioCash.finalizeExact
#check FolioCash.invalidStartReturnsError
#print axioms FolioCash.invalidStartReturnsError
#check FolioCash.invalidLegReturnsError
#print axioms FolioCash.invalidLegReturnsError
#check FolioCash.invalidFinalizationReturnsError
#print axioms FolioCash.invalidFinalizationReturnsError
#check FolioCash.Examples.patientTwoUnits
#print axioms FolioCash.Examples.patientTwoUnits
#check FolioCash.Examples.completeHundred
#print axioms FolioCash.Examples.completeHundred
#check FolioCash.Examples.completeOneShort
#print axioms FolioCash.Examples.completeOneShort
#check FolioCash.Examples.earlyStopAtCeiling
#print axioms FolioCash.Examples.earlyStopAtCeiling
#check FolioCash.Examples.boundaries
#print axioms FolioCash.Examples.boundaries
#check FolioCash.Examples.rejectionBoundaries
#print axioms FolioCash.Examples.rejectionBoundaries
#check FolioCash.Examples.overflowAndCancellation
#print axioms FolioCash.Examples.overflowAndCancellation
#check FolioCash.Examples.protectedAndInvalid
#print axioms FolioCash.Examples.protectedAndInvalid
#check FolioCash.resultOfSpec
#print axioms FolioCash.resultOfSpec
#check FolioCash.checkedAddExact
#print axioms FolioCash.checkedAddExact
#check FolioCash.checkedAddOverflow
#print axioms FolioCash.checkedAddOverflow
#check FolioCash.ceilingExact
#print axioms FolioCash.ceilingExact
#check FolioCash.ceilingOverflow
#print axioms FolioCash.ceilingOverflow
#check FolioCash.productExact
#print axioms FolioCash.productExact
#check FolioCash.floorExact
#print axioms FolioCash.floorExact
#check FolioCash.sourceBit
#print axioms FolioCash.sourceBit
#check FolioCash.acceptedLeg
#print axioms FolioCash.acceptedLeg
#check FolioCash.preservesBounds
#print axioms FolioCash.preservesBounds
#check FolioCash.rejectProtected
#print axioms FolioCash.rejectProtected
#check FolioCash.rejectAfterTarget
#print axioms FolioCash.rejectAfterTarget
#check FolioCash.rejectBadIndex
#print axioms FolioCash.rejectBadIndex
#check FolioCash.inactiveTest
#print axioms FolioCash.inactiveTest
#check FolioCash.completedTest
#print axioms FolioCash.completedTest
#check FolioCash.kindTest
#print axioms FolioCash.kindTest
#check FolioCash.policyTest
#print axioms FolioCash.policyTest
#check FolioCash.bindSuccess
#print axioms FolioCash.bindSuccess
#check FolioCash.validPolicyClock
#print axioms FolioCash.validPolicyClock
#check FolioCash.beginGuards
#print axioms FolioCash.beginGuards
#check FolioCash.rejectTerminal
#print axioms FolioCash.rejectTerminal
#check FolioCash.rejectInvalidStart
#print axioms FolioCash.rejectInvalidStart
#check FolioCash.rejectExpired
#print axioms FolioCash.rejectExpired
#check FolioCash.rejectStale
#print axioms FolioCash.rejectStale
#check FolioCash.cancelExact
#print axioms FolioCash.cancelExact
#check FolioCash.recoveryGate
#print axioms FolioCash.recoveryGate
#check FolioCash.successfulFinalization
#print axioms FolioCash.successfulFinalization
#check FolioCash.completeShortfall
#print axioms FolioCash.completeShortfall
#check FolioCash.rejectIncomplete
#print axioms FolioCash.rejectIncomplete
#check FolioCash.sequenceOverflow
#print axioms FolioCash.sequenceOverflow
#check FolioCash.ceilingSafe
#print axioms FolioCash.ceilingSafe
#check FolioCash.termsExact
#print axioms FolioCash.termsExact
#check FolioCash.validatePolicyExact
#print axioms FolioCash.validatePolicyExact
#check FolioCash.validateAccountingTotal
#print axioms FolioCash.validateAccountingTotal
#check FolioCash.validateAccountingExact
#print axioms FolioCash.validateAccountingExact
#check FolioCash.beginTotal
#print axioms FolioCash.beginTotal
#check FolioCash.beginExact
#print axioms FolioCash.beginExact
#check FolioCash.legTotal
#print axioms FolioCash.legTotal
#check FolioCash.finalizeTotal
#print axioms FolioCash.finalizeTotal
#check FolioCash.acceptedPrefix
#print axioms FolioCash.acceptedPrefix
#check FolioCash.committedBatch
#print axioms FolioCash.committedBatch
#check FolioCash.historyExact
#print axioms FolioCash.historyExact
