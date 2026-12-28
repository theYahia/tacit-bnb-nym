// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {TacitEvmPool, ITransactVerifier} from "../src/TacitEvmPool.sol";
import {TransactVerifier} from "../src/TransactVerifier.sol";
import {MockBep20} from "../src/MockBep20.sol";

interface Vm {
    function expectRevert(bytes4 selector) external;
    function deal(address who, uint256 newBalance) external;
    function prank(address msgSender) external;
    function startPrank(address msgSender) external;
    function stopPrank() external;
    function chainId(uint256 newChainId) external;
    function assume(bool condition) external;
}

contract MockVerifier is ITransactVerifier {
    bool public accept = true;

    function setAccept(bool value) external {
        accept = value;
    }

    function verifyProof(
        uint256[2] calldata,
        uint256[2][2] calldata,
        uint256[2] calldata,
        uint256[11] calldata
    ) external view returns (bool) {
        return accept;
    }
}

contract FeeOnTransferBep20 is MockBep20 {
    constructor() MockBep20("FeeToken", "FEE") {}

    function _transfer(address from, address to, uint256 amount) internal override returns (bool) {
        require(balanceOf[from] >= amount, "INSUFFICIENT_BALANCE");
        uint256 fee = amount / 100; // 1% tax
        unchecked {
            balanceOf[from] -= amount;
            balanceOf[to] += (amount - fee);
            totalSupply -= fee;
        }
        emit Transfer(from, to, amount - fee);
        return true;
    }
}

contract TacitEvmPoolTest {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 internal constant P = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    int256 internal constant P_INT = int256(P);
    uint256 internal constant EMPTY_ROOT = 21443572485391568159800782191812935835534334817699172242223315142338162256601;

    MockVerifier internal mockVerifier;
    TransactVerifier internal realVerifier;
    TacitEvmPool internal nativePool;
    MockBep20 internal token;
    TacitEvmPool internal bep20Pool;

    address internal constant ALICE = address(0xA11CE);
    address internal constant BOB = address(0xB0B);
    address internal constant RELAYER = address(0x7E1A);

    function setUp() public {
        vm.chainId(97); // BSC Testnet
        mockVerifier = new MockVerifier();
        realVerifier = new TransactVerifier();
        nativePool = new TacitEvmPool(address(mockVerifier), address(0));
        token = new MockBep20("Test Shielded USD", "tUSD");
        bep20Pool = new TacitEvmPool(address(mockVerifier), address(token));
        vm.deal(ALICE, 100 ether);
        vm.deal(RELAYER, 10 ether);
        token.mint(ALICE, 100_000 ether);
    }

    function _publicAmount(int256 extAmount, uint256 fee) internal pure returns (uint256) {
        int256 pa = (extAmount - int256(fee)) % P_INT;
        if (pa < 0) pa += P_INT;
        return uint256(pa);
    }

    function _inputs(
        TacitEvmPool pool,
        bytes32 membershipRoot,
        bytes32 oldRoot,
        bytes32 newRoot,
        uint256 startIndex,
        address recipient,
        int256 extAmount,
        address relayer,
        uint256 fee,
        bytes memory memo0,
        bytes memory memo1,
        bytes32 nf0,
        bytes32 nf1,
        bytes32 out0,
        bytes32 out1
    ) internal view returns (uint256[11] memory pub) {
        uint256 extHash = uint256(
            keccak256(abi.encode(block.chainid, address(pool), recipient, extAmount, relayer, fee, keccak256(memo0), keccak256(memo1)))
        ) % P;
        pub[0] = uint256(membershipRoot);
        pub[1] = uint256(oldRoot);
        pub[2] = uint256(newRoot);
        pub[3] = startIndex;
        pub[4] = _publicAmount(extAmount, fee);
        pub[5] = extHash;
        pub[6] = pool.ASSET_FIELD();
        pub[7] = uint256(nf0);
        pub[8] = uint256(nf1);
        pub[9] = uint256(out0);
        pub[10] = uint256(out1);
    }

    function _zeroProof() internal pure returns (uint256[2] memory a, uint256[2][2] memory b, uint256[2] memory c) {
        return (a, b, c);
    }

    function test_ConstructorInitialStateAndAssetBinding() public view {
        require(nativePool.root() == bytes32(EMPTY_ROOT), "empty root mismatch");
        require(nativePool.nextIndex() == 0, "initial index must be 0");
        require(nativePool.everKnownRoot(bytes32(EMPTY_ROOT)), "empty root must be known");
        require(nativePool.rootSize(bytes32(EMPTY_ROOT)) == 0, "empty root size must be 0");
        uint256 wantNativeAsset = uint256(keccak256(abi.encode(uint256(97), address(nativePool), address(0)))) % P;
        require(nativePool.ASSET_FIELD() == wantNativeAsset, "native asset field mismatch");
        uint256 wantBep20Asset = uint256(keccak256(abi.encode(uint256(97), address(bep20Pool), address(token)))) % P;
        require(bep20Pool.ASSET_FIELD() == wantBep20Asset, "bep20 asset field mismatch");
        require(nativePool.ASSET_FIELD() != bep20Pool.ASSET_FIELD(), "pools must have distinct asset domain");
    }

    function test_ConstructorRejectsInvalidAddresses() public {
        vm.expectRevert(TacitEvmPool.ZeroAddress.selector);
        new TacitEvmPool(address(0), address(0));

        vm.expectRevert(TacitEvmPool.NotAContract.selector);
        new TacitEvmPool(ALICE, address(0));

        vm.expectRevert(TacitEvmPool.NotAContract.selector);
        new TacitEvmPool(address(mockVerifier), ALICE);
    }

    function test_NativeLifecycle_DepositPrivateSendPublicExitWithRelayerFee() public {
        (uint256[2] memory a, uint256[2][2] memory b, uint256[2] memory c) = _zeroProof();

        // 1. Alice deposits 1 ether
        bytes32 r0 = nativePool.root();
        bytes32 r1 = bytes32(uint256(101));
        uint256[11] memory depIn = _inputs(
            nativePool, r0, r0, r1, 0, address(0), int256(1 ether), address(0), 0,
            hex"aa", hex"", bytes32(0), bytes32(0), bytes32(uint256(1)), bytes32(0)
        );
        vm.prank(ALICE);
        nativePool.transact{value: 1 ether}(a, b, c, depIn, address(0), int256(1 ether), address(0), 0, hex"aa", hex"");
        require(address(nativePool).balance == 1 ether, "pool balance after deposit");
        require(nativePool.root() == r1 && nativePool.nextIndex() == 2, "head after deposit");

        // 2. Alice -> Bob private transfer (extAmount == 0, 0 msg.value, inserts 2 leaves)
        bytes32 r2 = bytes32(uint256(202));
        bytes32 nfAlice = bytes32(uint256(7001));
        uint256[11] memory sendIn = _inputs(
            nativePool, r1, r1, r2, 2, address(0), 0, address(0), 0,
            hex"bb", hex"cc", nfAlice, bytes32(0), bytes32(uint256(2)), bytes32(uint256(3))
        );
        vm.prank(RELAYER);
        nativePool.transact(a, b, c, sendIn, address(0), 0, address(0), 0, hex"bb", hex"cc");
        require(nativePool.nullified(nfAlice), "alice nullifier must be spent");
        require(nativePool.root() == r2 && nativePool.nextIndex() == 4, "head after send");
        require(nativePool.everKnownRoot(r1) && nativePool.rootSize(r1) == 2, "historical root preserved");

        // 3. Bob full exit (0.29 ether to BOB + 0.01 ether fee to RELAYER, zero output leaves -> root unchanged)
        bytes32 nfBob = bytes32(uint256(8001));
        uint256 bobBefore = BOB.balance;
        uint256 relayerBefore = RELAYER.balance;
        uint256[11] memory exitIn = _inputs(
            nativePool, r2, r2, r2, 4, BOB, -int256(0.29 ether), RELAYER, 0.01 ether,
            hex"", hex"", nfBob, bytes32(0), bytes32(0), bytes32(0)
        );
        vm.prank(RELAYER);
        nativePool.transact(a, b, c, exitIn, BOB, -int256(0.29 ether), RELAYER, 0.01 ether, hex"", hex"");
        require(BOB.balance - bobBefore == 0.29 ether, "bob exit amount");
        require(RELAYER.balance - relayerBefore == 0.01 ether, "relayer fee amount");
        require(address(nativePool).balance == 0.7 ether, "remaining pool balance");
        require(nativePool.root() == r2 && nativePool.nextIndex() == 4, "zero-output exit preserves head");

        bytes32[] memory nfs = new bytes32[](3);
        nfs[0] = nfAlice;
        nfs[1] = nfBob;
        nfs[2] = bytes32(uint256(9999));
        bool[] memory spent = nativePool.isSpent(nfs);
        require(spent[0] && spent[1] && !spent[2], "isSpent vector mismatch");
    }

    function test_RevertOnDoubleSpendAndDuplicateNullifier() public {
        (uint256[2] memory a, uint256[2][2] memory b, uint256[2] memory c) = _zeroProof();
        bytes32 r0 = nativePool.root();
        bytes32 nf = bytes32(uint256(555));

        // Duplicate nf0 == nf1 in same tx
        uint256[11] memory dupIn = _inputs(
            nativePool, r0, r0, bytes32(uint256(11)), 0, address(0), 0, address(0), 0,
            hex"", hex"", nf, nf, bytes32(uint256(1)), bytes32(0)
        );
        vm.expectRevert(TacitEvmPool.AlreadyNullified.selector);
        nativePool.transact(a, b, c, dupIn, address(0), 0, address(0), 0, hex"", hex"");

        // Spend nf once, then replay
        uint256[11] memory firstIn = _inputs(
            nativePool, r0, r0, bytes32(uint256(12)), 0, address(0), 0, address(0), 0,
            hex"", hex"", nf, bytes32(0), bytes32(uint256(1)), bytes32(0)
        );
        nativePool.transact(a, b, c, firstIn, address(0), 0, address(0), 0, hex"", hex"");

        bytes32 r1 = nativePool.root();
        uint256[11] memory replayIn = _inputs(
            nativePool, r1, r1, bytes32(uint256(13)), 2, address(0), 0, address(0), 0,
            hex"", hex"", nf, bytes32(0), bytes32(uint256(2)), bytes32(0)
        );
        vm.expectRevert(TacitEvmPool.AlreadyNullified.selector);
        nativePool.transact(a, b, c, replayIn, address(0), 0, address(0), 0, hex"", hex"");
    }

    function test_RevertOnTamperedExtDataStaleRootAndWrongEthValue() public {
        (uint256[2] memory a, uint256[2][2] memory b, uint256[2] memory c) = _zeroProof();
        bytes32 r0 = nativePool.root();

        // Tamper recipient after extDataHash computed -> BadProof
        uint256[11] memory validIn = _inputs(
            nativePool, r0, r0, bytes32(uint256(21)), 0, BOB, 0, address(0), 0,
            hex"01", hex"", bytes32(0), bytes32(0), bytes32(uint256(9)), bytes32(0)
        );
        vm.expectRevert(TacitEvmPool.BadProof.selector);
        nativePool.transact(a, b, c, validIn, ALICE, 0, address(0), 0, hex"01", hex"");

        // Stale oldRoot on inserting tx -> StaleRoot
        uint256[11] memory staleIn = _inputs(
            nativePool, r0, bytes32(uint256(999)), bytes32(uint256(22)), 0, address(0), 0, address(0), 0,
            hex"", hex"", bytes32(0), bytes32(0), bytes32(uint256(9)), bytes32(0)
        );
        vm.expectRevert(TacitEvmPool.StaleRoot.selector);
        nativePool.transact(a, b, c, staleIn, address(0), 0, address(0), 0, hex"", hex"");

        // Unknown membership root -> UnknownMembershipRoot
        uint256[11] memory badRootIn = _inputs(
            nativePool, bytes32(uint256(888)), r0, bytes32(uint256(23)), 0, address(0), 0, address(0), 0,
            hex"", hex"", bytes32(0), bytes32(0), bytes32(uint256(9)), bytes32(0)
        );
        vm.expectRevert(TacitEvmPool.UnknownMembershipRoot.selector);
        nativePool.transact(a, b, c, badRootIn, address(0), 0, address(0), 0, hex"", hex"");

        // Wrong msg.value for native deposit -> EthValueMismatch
        uint256[11] memory depIn = _inputs(
            nativePool, r0, r0, bytes32(uint256(24)), 0, address(0), int256(1 ether), address(0), 0,
            hex"", hex"", bytes32(0), bytes32(0), bytes32(uint256(9)), bytes32(0)
        );
        vm.prank(ALICE);
        vm.expectRevert(TacitEvmPool.EthValueMismatch.selector);
        nativePool.transact{value: 0.5 ether}(a, b, c, depIn, address(0), int256(1 ether), address(0), 0, hex"", hex"");
    }

    function test_Bep20Pool_LifecycleAndFeeOnTransferRejection() public {
        (uint256[2] memory a, uint256[2][2] memory b, uint256[2] memory c) = _zeroProof();
        bytes32 r0 = bep20Pool.root();
        bytes32 r1 = bytes32(uint256(301));

        // 1. Alice approves and deposits 500 tUSD
        vm.startPrank(ALICE);
        token.approve(address(bep20Pool), 500 ether);
        uint256[11] memory depIn = _inputs(
            bep20Pool, r0, r0, r1, 0, address(0), int256(500 ether), address(0), 0,
            hex"de", hex"", bytes32(0), bytes32(0), bytes32(uint256(111)), bytes32(0)
        );
        // Native ETH sent to BEP-20 pool must revert with EthNotAccepted
        vm.expectRevert(TacitEvmPool.EthNotAccepted.selector);
        bep20Pool.transact{value: 1 wei}(a, b, c, depIn, address(0), int256(500 ether), address(0), 0, hex"de", hex"");

        bep20Pool.transact(a, b, c, depIn, address(0), int256(500 ether), address(0), 0, hex"de", hex"");
        vm.stopPrank();
        require(token.balanceOf(address(bep20Pool)) == 500 ether, "bep20 pool balance");

        // 2. Withdraw 200 tUSD to BOB + 5 tUSD fee to RELAYER
        uint256[11] memory outIn = _inputs(
            bep20Pool, r1, r1, r1, 2, BOB, -int256(200 ether), RELAYER, 5 ether,
            hex"", hex"", bytes32(uint256(9001)), bytes32(0), bytes32(0), bytes32(0)
        );
        bep20Pool.transact(a, b, c, outIn, BOB, -int256(200 ether), RELAYER, 5 ether, hex"", hex"");
        require(token.balanceOf(BOB) == 200 ether, "bob bep20 exit");
        require(token.balanceOf(RELAYER) == 5 ether, "relayer bep20 fee");
        require(token.balanceOf(address(bep20Pool)) == 295 ether, "remaining bep20 balance");

        // 3. Fee-on-transfer BEP-20 must revert with FeeOnTransferAsset
        FeeOnTransferBep20 taxToken = new FeeOnTransferBep20();
        TacitEvmPool taxPool = new TacitEvmPool(address(mockVerifier), address(taxToken));
        taxToken.mint(ALICE, 1000 ether);
        vm.startPrank(ALICE);
        taxToken.approve(address(taxPool), 100 ether);
        uint256[11] memory taxIn = _inputs(
            taxPool, taxPool.root(), taxPool.root(), bytes32(uint256(401)), 0, address(0), int256(100 ether),
            address(0), 0, hex"", hex"", bytes32(0), bytes32(0), bytes32(uint256(55)), bytes32(0)
        );
        vm.expectRevert(TacitEvmPool.FeeOnTransferAsset.selector);
        taxPool.transact(a, b, c, taxIn, address(0), int256(100 ether), address(0), 0, hex"", hex"");
        vm.stopPrank();
    }

    function test_RealGroth16VerifierRejectsForgedProof() public {
        TacitEvmPool realPool = new TacitEvmPool(address(realVerifier), address(0));
        (uint256[2] memory a, uint256[2][2] memory b, uint256[2] memory c) = _zeroProof();
        bytes32 r0 = realPool.root();
        uint256[11] memory pub = _inputs(
            realPool, r0, r0, bytes32(uint256(777)), 0, address(0), int256(0.001 ether), address(0), 0,
            hex"", hex"", bytes32(0), bytes32(0), bytes32(uint256(1)), bytes32(0)
        );
        vm.prank(ALICE);
        vm.expectRevert(TacitEvmPool.BadProof.selector);
        realPool.transact{value: 0.001 ether}(a, b, c, pub, address(0), int256(0.001 ether), address(0), 0, hex"", hex"");
    }

    function testFuzz_NativeDepositWithdrawConservation(uint96 depositAmt, uint96 withdrawAmt, uint96 feeAmt) public {
        vm.assume(depositAmt > 0 && depositAmt <= 50 ether);
        vm.assume(uint256(withdrawAmt) + uint256(feeAmt) <= uint256(depositAmt));
        vm.assume(withdrawAmt > 0);

        (uint256[2] memory a, uint256[2][2] memory b, uint256[2] memory c) = _zeroProof();
        bytes32 r0 = nativePool.root();
        bytes32 r1 = bytes32(uint256(depositAmt) + 1);
        uint256[11] memory depIn = _inputs(
            nativePool, r0, r0, r1, 0, address(0), int256(uint256(depositAmt)), address(0), 0,
            hex"", hex"", bytes32(0), bytes32(0), bytes32(uint256(1)), bytes32(0)
        );
        vm.prank(ALICE);
        nativePool.transact{value: depositAmt}(a, b, c, depIn, address(0), int256(uint256(depositAmt)), address(0), 0, hex"", hex"");

        address feeRelayer = feeAmt == 0 ? address(0) : RELAYER;
        uint256 bobBefore = BOB.balance;
        uint256 relayerBefore = RELAYER.balance;
        uint256[11] memory outIn = _inputs(
            nativePool, r1, r1, r1, 2, BOB, -int256(uint256(withdrawAmt)), feeRelayer, uint256(feeAmt),
            hex"", hex"", bytes32(uint256(12345)), bytes32(0), bytes32(0), bytes32(0)
        );
        nativePool.transact(a, b, c, outIn, BOB, -int256(uint256(withdrawAmt)), feeRelayer, uint256(feeAmt), hex"", hex"");

        require(BOB.balance - bobBefore == withdrawAmt, "bob payout conservation");
        require(RELAYER.balance - relayerBefore == feeAmt, "relayer fee conservation");
        require(address(nativePool).balance == uint256(depositAmt) - uint256(withdrawAmt) - uint256(feeAmt), "pool residual conservation");
    }
}
